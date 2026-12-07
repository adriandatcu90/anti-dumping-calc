#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Calculator taxe import Romania - server local.

Ruleaza doar pe calculatorul tau (http://127.0.0.1:8765) si face trei lucruri:
  1. serveste interfata web din folderul "static";
  2. cauta codul tarifar in TARIC RO (http://taric3.customs.ro:9080) si extrage masurile
     (taxa tara terta, taxe aditionale, anti-dumping / compensatorii, accize, TVA etc.);
  3. citeste cursul de schimb vamal lunar de pe www.customs.ro (sau din cache/curs/AAAA-LL.json).
     Din afara retelei vamale (ex. pe Render) www.customs.ro este protejat de Cloudflare si
     refuza programele (HTTP 403); atunci cursul lunii se pune in cache/curs/ cu scriptul
     „Actualizeaza curs Render.bat” (rulat pe VPN) sau se lipeste din pagina customs.ro in aplicatie.

Foloseste numai biblioteca standard Python (nu trebuie instalat nimic).
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import ssl
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_ID = "calculator-taxe-import"
APP_VERSION = "1.1.0"
HOST = "0.0.0.0"
DEFAULT_PORT = int(os.environ.get("PORT", 8765))
# Browserul de pe acelasi calculator deschide 127.0.0.1 (adresa http://0.0.0.0 nu merge in Chrome/Brave).
LOCAL_HOST = "127.0.0.1"

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CACHE_DIR = BASE_DIR / "cache"

TARIC_BASE = "http://taric3.customs.ro:9080/taric/web/"
RATES_URL = "https://www.customs.ro/info-publice/curs-valutar/pentru-determinarea-valorii-in-vama"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
HTTP_TIMEOUT = 30
RATES_TIMEOUT = 15
TARIC_WORKERS = 4

# Coduri ISO folosite uzual, dar care in TARIC au alt cod.
COUNTRY_ALIASES = {"RS": "XS", "UK": "GB"}

MONTHS_RO = [
    "", "ianuarie", "februarie", "martie", "aprilie", "mai", "iunie",
    "iulie", "august", "septembrie", "octombrie", "noiembrie", "decembrie",
]


class UserError(Exception):
    """Date de intrare invalide (raspuns HTTP 400)."""


class UpstreamError(Exception):
    """TARIC sau customs.ro nu pot fi accesate (raspuns HTTP 502)."""


class BlockedError(UpstreamError):
    """Site-ul refuza accesul programelor (protectie anti-bot, ex. Cloudflare)."""


# ---------------------------------------------------------------------------
# HTTP, cache si utilitare text
# ---------------------------------------------------------------------------

_ssl_context = ssl.create_default_context()
_disk_lock = threading.Lock()


def describe_error(error: Exception | None) -> str:
    if isinstance(error, urllib.error.HTTPError):
        return f"HTTP {error.code}"
    if isinstance(error, urllib.error.URLError):
        return str(error.reason)
    return str(error) if error else "eroare necunoscuta"


def is_bot_challenge(error: urllib.error.HTTPError) -> bool:
    """Raspuns al protectiei anti-bot (Cloudflare): reincercarea nu ajuta."""
    if error.code not in (403, 429, 503) or error.headers is None:
        return False
    if (error.headers.get("cf-mitigated") or "").lower() == "challenge":
        return True
    return "cloudflare" in (error.headers.get("Server") or "").lower()


def http_get(url: str, data: bytes | None = None, attempts: int = 2, timeout: float = HTTP_TIMEOUT) -> str:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ro-RO,ro;q=0.9,en;q=0.5",
    }
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    host = urllib.parse.urlparse(url).netloc
    last_error: Exception | None = None
    for attempt in range(attempts):
        request = urllib.request.Request(url, data=data, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout, context=_ssl_context) as response:
                raw = response.read()
                charset = response.headers.get_content_charset() or "utf-8"
                return raw.decode(charset, errors="replace")
        except urllib.error.HTTPError as error:
            if is_bot_challenge(error):
                raise BlockedError(
                    f"{host} refuză accesul programelor (HTTP {error.code}, protecție anti-bot Cloudflare)"
                ) from error
            last_error = error
            if error.code < 500 and error.code != 429:
                break
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as error:
            last_error = error
        if attempt + 1 < attempts:
            time.sleep(0.6 * (attempt + 1))
    raise UpstreamError(f"Nu pot accesa {host} ({describe_error(last_error)}). Verificați conexiunea la internet.")


class TTLCache:
    def __init__(self, ttl_seconds: float, max_items: int = 400):
        self.ttl = ttl_seconds
        self.max_items = max_items
        self._items: dict = {}
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            item = self._items.get(key)
            if item is None:
                return None
            stored_at, value = item
            if time.time() - stored_at > self.ttl:
                del self._items[key]
                return None
            return value

    def set(self, key, value):
        with self._lock:
            if key not in self._items and len(self._items) >= self.max_items:
                oldest = min(self._items, key=lambda existing: self._items[existing][0])
                del self._items[oldest]
            self._items[key] = (time.time(), value)


TARIC_CACHE = TTLCache(30 * 60)
BROWSE_CACHE = TTLCache(6 * 3600)
CONDITIONS_CACHE = TTLCache(6 * 3600, max_items=3000)
RATES_CACHE = TTLCache(12 * 3600)


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def write_json(path: Path, data) -> None:
    with _disk_lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(temporary, path)


TAG_RE = re.compile(r"<[^>]+>")
SPACE_RE = re.compile(r"\s+")


def clean_text(fragment: str) -> str:
    fragment = re.sub(r"<br\s*/?>", " ", fragment or "", flags=re.I)
    fragment = TAG_RE.sub(" ", fragment)
    fragment = html.unescape(fragment)
    return SPACE_RE.sub(" ", fragment).strip()


def parse_ro_number(text: str) -> float | None:
    value = (text or "").strip().replace(" ", "")
    if not value:
        return None
    if "," in value and "." in value:
        value = value.replace(".", "").replace(",", ".")
    else:
        value = value.replace(",", ".")
    try:
        return float(value)
    except ValueError:
        return None


def first(query: dict, name: str) -> str:
    values = query.get(name)
    return values[0].strip() if values else ""


def parse_day(value: str) -> date:
    if not value:
        return date.today()
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError as error:
        raise UserError("Data trebuie sa fie in formatul AAAA-LL-ZZ.") from error


# ---------------------------------------------------------------------------
# TARIC RO
# ---------------------------------------------------------------------------

def taric_date_params(day: date) -> dict:
    return {"Year": str(day.year), "Month": f"{day.month:02d}", "Day": f"{day.day:02d}"}


def taric_measures_url(code: str, country: str, day: date) -> str:
    params = {
        "issection": "n",
        "expandelem": code,
        "Country": country or "----------",
        "searchimport": "Cautare masuri-import",
        **taric_date_params(day),
        "startpos": "1",
        "ctmode": "C",
    }
    return TARIC_BASE + "browseorsearch_RO?" + urllib.parse.urlencode(params)


def taric_browse_url(code: str, day: date) -> str:
    params = {
        "issection": "n",
        "expandelem": code,
        "Country": "----------",
        "importbutton": "Navigare nomenclatura-import",
        **taric_date_params(day),
        "startpos": "1",
        "ctmode": "C",
    }
    return TARIC_BASE + "browsetariffi2_RO?" + urllib.parse.urlencode(params)


MEASURE_BLOCK_RE = re.compile(
    r'<tr class="even_line">(?P<geo>.*?)</tr>\s*<tr>\s*<td COLSPAN="2"[^>]*>(?P<duty>.*?)</td>\s*'
    r'<td colspan="2"[^>]*>(?P<side>.*?)</td>\s*</tr>',
    re.S | re.I,
)
TD_RE = re.compile(r"<td[^>]*>(.*?)</td>", re.S | re.I)
BOLD_RE = re.compile(r"<b>(.*?)</b>", re.S | re.I)
RED_NAME_RE = re.compile(r'<font color="#FF0033">(.*?)</font>', re.S | re.I)
SCREEN_TITLE_RE = re.compile(r'class="data_screen_title">(.*?)</font>', re.S | re.I)


def parse_measure_block(match: re.Match, index: int) -> dict:
    geo_cells = TD_RE.findall(match.group("geo"))
    area_cell = geo_cells[1] if len(geo_cells) > 1 else ""
    exclusion_cell = geo_cells[2] if len(geo_cells) > 2 else ""
    links_cell = geo_cells[3] if len(geo_cells) > 3 else ""
    duty_cell = match.group("duty")
    side_cell = match.group("side")

    parts = re.split(r"<br\s*/?>", duty_cell, maxsplit=1, flags=re.I)
    head = parts[0]
    extra = clean_text(parts[1]) if len(parts) > 1 else ""

    red_name = RED_NAME_RE.search(head)
    bold_parts = BOLD_RE.findall(head)
    if red_name:
        kind = "restriction"
        name = clean_text(red_name.group(1))
        expression = ""
    else:
        kind = "measure"
        name = clean_text(bold_parts[0]).rstrip(":").strip() if bold_parts else clean_text(head)
        expression = clean_text(bold_parts[1]) if len(bold_parts) > 1 else ""

    area_code = re.search(r"(?:Isocode|Area)=([A-Za-z0-9]+)", area_cell)
    certificate = re.search(r"displaycertificates_RO\?measureid=(\d+)", links_cell)
    addcode_link = re.search(r"addcodemesid=(\d+)", side_cell)
    measure_id_match = certificate or addcode_link
    regulation = re.search(
        r'href="(displayregulation_RO\?[^"]+)"[^>]*>\s*Reglementare(?:&nbsp;|\s)*([A-Za-z0-9]+)',
        links_cell,
        re.I,
    )
    additional_code = re.search(r"Cod Aditional(?:&nbsp;|\s)*([A-Z0-9]{4})", side_cell, re.I)
    order_number = re.search(r"Numar de ordine\s*(\d{6})", extra)
    end_date = re.search(r"Data de sfarsit\s*([0-9/]+)", extra)

    return {
        "key": f"m{index}",
        "kind": kind,
        "name": name,
        "expression": expression,
        "extra": extra,
        "area": clean_text(area_cell),
        "areaCode": area_code.group(1) if area_code else None,
        "areaIsCountry": "Isocode=" in area_cell,
        "exclusions": re.findall(r"(?:Isocode|Area)=([A-Za-z0-9]+)", exclusion_cell),
        "footnotes": re.findall(r"footnote=([A-Z]{2}\d+)", links_cell),
        "regulation": regulation.group(2) if regulation else None,
        "regulationUrl": TARIC_BASE + html.unescape(regulation.group(1)) if regulation else None,
        "hasConditions": certificate is not None,
        "measureId": measure_id_match.group(1) if measure_id_match else None,
        "additionalCode": additional_code.group(1).upper() if additional_code else None,
        "orderNumber": order_number.group(1) if order_number else None,
        "endDate": end_date.group(1) if end_date else None,
    }


def parse_measures_page(page: str) -> dict:
    title = SCREEN_TITLE_RE.search(page)
    title_text = clean_text(title.group(1)) if title else ""
    if "Codul nomenclatura nu exista" in page:
        return {"status": "not_found"}
    if title_text.startswith("Arbore nomenclatura"):
        return {"status": "not_leaf"}

    header = re.search(
        r'<td valign="top" width="30%"><b>(\d+)</b></td><td width="52%">(.*?)</td>',
        page,
        re.S | re.I,
    )
    unit = re.search(r"Unitate suplimentara(?:&nbsp;|\s)*</b>(.*?)</td>", page, re.S | re.I)
    reference_date = re.search(r"Data valabilitate referinta:(?:&nbsp;|\s)*(\d{4}/\d{2}/\d{2})", page)
    measures = [parse_measure_block(match, index) for index, match in enumerate(MEASURE_BLOCK_RE.finditer(page))]
    assign_stable_keys(measures)
    if header is None and not measures:
        return {"status": "unknown_page", "title": title_text}
    return {
        "status": "ok",
        "code": header.group(1) if header else None,
        "description": clean_text(header.group(2)) if header else "",
        "supplementaryUnit": clean_text(unit.group(1)) if unit else "",
        "referenceDate": reference_date.group(1) if reference_date else None,
        "measures": measures,
    }


def assign_stable_keys(measures: list) -> None:
    """Chei stabile intre sesiuni, ca selectiile salvate sa ramana pe aceeasi masura."""
    used = set()
    for measure in measures:
        signature = "|".join([
            measure["kind"],
            measure["name"],
            measure["areaCode"] or "",
            measure["additionalCode"] or "",
            measure["orderNumber"] or "",
            measure["measureId"] or "",
        ])
        key = "m" + format(zlib.crc32(signature.encode("utf-8")), "08x")
        suffix = 2
        unique_key = key
        while unique_key in used:
            unique_key = f"{key}-{suffix}"
            suffix += 1
        used.add(unique_key)
        measure["key"] = unique_key


def annotate_applicability(measures: list, country: str) -> None:
    for measure in measures:
        applicable = True
        reason = ""
        if country:
            if country in measure["exclusions"]:
                applicable = False
                reason = f"{country} este exclusa din aceasta masura"
            elif measure["areaIsCountry"] and measure["areaCode"] and measure["areaCode"] != country:
                applicable = False
                reason = f"Masura se aplica doar pentru {measure['area']}"
        measure["applicable"] = applicable
        measure["notApplicableReason"] = reason


TREE_ROW_RE = re.compile(
    r'<TR[^>]*>\s*<TD valign="top" WIDTH="\d+">(?P<code_cell>.*?)</TD>\s*<TD>(?P<desc>.*?)</TD>',
    re.S | re.I,
)
TREE_LINK_RE = re.compile(r'<A HREF="[^"]*expandelem=(\d+)[^"]*"[^>]*>(.*?)</A>', re.S | re.I)


def parse_browse_rows(page: str, prefix: str) -> list:
    rows = []
    seen = set()
    for match in TREE_ROW_RE.finditer(page):
        code_cell = match.group("code_cell")
        link = TREE_LINK_RE.search(code_cell)
        if not link:
            continue
        code = link.group(1)
        if not code.startswith(prefix) or code == prefix or code in seen:
            continue
        seen.add(code)
        rows.append({
            "code": code,
            "level": clean_text(code_cell[: link.start()]).count("-"),
            "description": clean_text(match.group("desc")),
            "isTaricCode": len(code) == 10,
        })
    return rows


def browse_children(code: str, day: date) -> list:
    prefix = code[:8] if len(code) >= 8 else code
    cache_key = (prefix, day.isoformat())
    cached = BROWSE_CACHE.get(cache_key)
    if cached is not None:
        return cached
    page = http_get(taric_browse_url(prefix, day))
    rows = parse_browse_rows(page, prefix)
    BROWSE_CACHE.set(cache_key, rows)
    return rows


CONDITION_TABLE_RE = re.compile(
    r'<table width="99%" style="border-collapse: collapse" border="0">(.*?)</table>',
    re.S | re.I,
)
CONDITION_ROW_RE = re.compile(r"<tr>\s*<td>(?P<condition>.*?)</td>\s*<td>(?P<action>.*?)</td>\s*</tr>", re.S | re.I)


def parse_conditions_page(page: str) -> list:
    options = []
    for table in CONDITION_TABLE_RE.findall(page):
        for row in CONDITION_ROW_RE.finditer(table):
            condition = clean_text(row.group("condition"))
            action_html = row.group("action")
            amount_match = BOLD_RE.search(action_html)
            amount = clean_text(amount_match.group(1)) if amount_match else ""
            action = clean_text(action_html[: amount_match.start()] if amount_match else action_html)
            certificate = re.search(r"\(([A-Z0-9]\d{3})\)", condition)
            normalized_condition = condition.lower()
            normalized_action = action.lower()
            options.append({
                "condition": condition,
                "certificate": certificate.group(1) if certificate else None,
                "action": action,
                "amount": amount,
                "notFulfilled": "nu este indeplinit" in normalized_condition,
                "notApplied": "nu se aplic" in normalized_action,
            })
    return options


def get_conditions(measure_id: str, day: date) -> list:
    cache_key = (measure_id, day.isoformat())
    cached = CONDITIONS_CACHE.get(cache_key)
    if cached is not None:
        return cached
    params = {"measureid": measure_id, **taric_date_params(day)}
    page = http_get(TARIC_BASE + "displaycertificates_RO?" + urllib.parse.urlencode(params))
    options = parse_conditions_page(page)
    CONDITIONS_CACHE.set(cache_key, options)
    return options


ADDCODES_FILE = CACHE_DIR / "coduri_aditionale.json"
_addcodes_memory: dict | None = None


def get_additional_code_description(code: str, measure_id: str, day: date) -> str:
    global _addcodes_memory
    if _addcodes_memory is None:
        _addcodes_memory = read_json(ADDCODES_FILE) or {}
    if code in _addcodes_memory:
        return _addcodes_memory[code]
    params = {"addcodemesid": measure_id, "addcodeern": "", **taric_date_params(day)}
    page = http_get(TARIC_BASE + "displayaddcode_RO?" + urllib.parse.urlencode(params))
    title = re.search(r"Cod aditional(?:&nbsp;|\s)*([A-Z0-9]{4})", page, re.I)
    if not title:
        return ""
    rest = page[title.end():]
    description_match = re.search(r'<td valign="top">(.*?)</td>', rest, re.S | re.I)
    description = clean_text(description_match.group(1)) if description_match else ""
    _addcodes_memory[title.group(1).upper()] = description
    write_json(ADDCODES_FILE, _addcodes_memory)
    return description


COUNTRIES_FILE = CACHE_DIR / "tari.json"


def get_countries(refresh: bool = False) -> dict:
    cached = read_json(COUNTRIES_FILE)
    if cached and not refresh and time.time() - cached.get("fetchedAtEpoch", 0) < 7 * 86400:
        return cached
    try:
        page = http_get(TARIC_BASE + "browsetariff_RO")
    except UpstreamError:
        if cached:
            return cached
        raise
    select = re.search(r'<select NAME="Country">(.*?)</select>', page, re.S | re.I)
    if not select:
        if cached:
            return cached
        raise UpstreamError("Nu am gasit lista de tari in TARIC.")
    countries = []
    for code, label in re.findall(r'<option VALUE="([A-Z0-9]{2,4})"[^>]*>(.*?)</option>', select.group(1), re.S | re.I):
        name = clean_text(label)
        if " - " in name:
            name = name.split(" - ", 1)[1]
        countries.append({"code": code, "name": name})
    result = {"countries": countries, "fetchedAtEpoch": time.time()}
    write_json(COUNTRIES_FILE, result)
    return result


def known_country_codes() -> set:
    try:
        return {country["code"] for country in get_countries()["countries"]}
    except UpstreamError:
        return set()


def normalize_country(value: str) -> str:
    code = (value or "").strip().upper()
    if " - " in code:
        code = code.split(" - ", 1)[0].strip()
    code = COUNTRY_ALIASES.get(code, code)
    if code and not re.fullmatch(r"[A-Z0-9]{2,4}", code):
        raise UserError("Tara de origine trebuie data prin codul TARIC (ex.: CN, TR, XS).")
    return code


# ---------------------------------------------------------------------------
# Curs valutar customs.ro
# ---------------------------------------------------------------------------

RATE_ROW_RE = re.compile(
    r'<div class="rand singlecol">\s*<div class="col-curs"[^>]*>\s*([^<]+?)\s*</div>\s*'
    r'<div class="col-curs"[^>]*>\s*([^<]+?)\s*</div>',
    re.S,
)
PERIOD_RE = re.compile(r'col-curs capul"[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*-\s*(\d{4}-\d{2}-\d{2})\s*<')


def parse_rates_page(page: str) -> tuple:
    period = PERIOD_RE.search(page)
    rates = []
    for label, value in RATE_ROW_RE.findall(page):
        label = label.strip().upper()
        number = parse_ro_number(value)
        if number is None:
            continue
        multiplier = re.fullmatch(r"([A-Z]{3})(\d+)", label)
        currency = multiplier.group(1) if multiplier else label
        units = int(multiplier.group(2)) if multiplier else 1
        rates.append({"currency": currency, "units": units, "value": number, "perUnit": number / units})
    return (period.group(1), period.group(2)) if period else None, rates


def rates_from_customs(year: int, month: int) -> dict:
    key = f"{year:04d}-{month:02d}"
    body = urllib.parse.urlencode({"an": str(year), "luna": str(month), "formFolder": "Aplica"}).encode()
    page = http_get(RATES_URL, data=body, timeout=RATES_TIMEOUT)
    period, rates = parse_rates_page(page)
    if not period or not rates:
        if 'name="luna"' in page:
            raise UserError(
                f"Cursul vamal pentru {MONTHS_RO[month]} {year} nu este publicat pe customs.ro. "
                "Puteți introduce cursul manual."
            )
        raise UpstreamError("Nu am găsit tabelul cu cursul valutar pe customs.ro.")
    if not period[0].startswith(key):
        raise UserError(
            f"Cursul vamal pentru {MONTHS_RO[month]} {year} nu este publicat pe customs.ro "
            f"(site-ul afișează perioada {period[0]} - {period[1]}). Puteți introduce cursul manual."
        )
    return {
        "month": key,
        "period": {"from": period[0], "to": period[1]},
        "rates": rates,
        "source": "customs.ro",
        "sourceUrl": RATES_URL,
        "fetchedAt": datetime.now().isoformat(timespec="seconds"),
    }


def get_rates(year: int, month: int, refresh: bool = False) -> dict:
    key = f"{year:04d}-{month:02d}"
    cache_file = CACHE_DIR / "curs" / f"{key}.json"
    if not refresh:
        cached = RATES_CACHE.get(key) or read_json(cache_file)
        if cached:
            RATES_CACHE.set(key, cached)
            return cached
    try:
        result = rates_from_customs(year, month)
    except BlockedError as error:
        # Din afara retelei vamale (ex. serverul Render) www.customs.ro raspunde programelor cu HTTP 403.
        cached = read_json(cache_file)
        if cached:
            RATES_CACHE.set(key, cached)
            return cached
        raise UpstreamError(
            f"Cursul vamal pentru {MONTHS_RO[month]} {year} nu poate fi descărcat automat: {error}. "
            "Preluați-l din pagina customs.ro (panoul „Curs valutar vamal”) sau introduceți-l manual."
        ) from error
    write_json(cache_file, result)
    RATES_CACHE.set(key, result)
    return result


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

def api_ping(query: dict) -> dict:
    return {"app": APP_ID, "version": APP_VERSION}


def api_rates(query: dict) -> dict:
    today = date.today()
    try:
        year = int(first(query, "year") or today.year)
        month = int(first(query, "month") or today.month)
    except ValueError as error:
        raise UserError("An sau luna invalida.") from error
    if not 1 <= month <= 12:
        raise UserError("Luna trebuie sa fie intre 1 si 12.")
    return get_rates(year, month, refresh=first(query, "refresh") == "1")


def api_countries(query: dict) -> dict:
    data = get_countries(refresh=first(query, "refresh") == "1")
    return {"countries": data["countries"]}


def api_browse(query: dict) -> dict:
    code = re.sub(r"\D", "", first(query, "code"))
    if len(code) < 2:
        raise UserError("Introduceti cel putin capitolul (2 cifre).")
    day = parse_day(first(query, "date"))
    return {"code": code, "children": browse_children(code, day)}


def api_taric(query: dict) -> dict:
    code = re.sub(r"\D", "", first(query, "code"))
    if len(code) < 4:
        raise UserError("Introduceti codul tarifar (10 cifre).")
    if len(code) > 10:
        raise UserError("Codul tarifar are maximum 10 cifre.")
    country = normalize_country(first(query, "country"))
    day = parse_day(first(query, "date"))
    if country:
        codes = known_country_codes()
        if codes and country not in codes:
            raise UserError(
                f"Codul de tara \u201e{country}\u201d nu exista in TARIC. Exemple: China = CN, Turcia = TR, Serbia = XS."
            )

    taric_url = taric_measures_url(code, country, day)
    if len(code) < 10:
        return {
            "status": "not_leaf",
            "code": code,
            "country": country,
            "date": day.isoformat(),
            "children": browse_children(code, day),
            "taricUrl": taric_browse_url(code, day),
        }

    cache_key = (code, country, day.isoformat())
    cached = TARIC_CACHE.get(cache_key)
    if cached is not None:
        return cached

    parsed = parse_measures_page(http_get(taric_url))
    parsed.update({"requestedCode": code, "country": country, "date": day.isoformat(), "taricUrl": taric_url})
    if parsed["status"] == "not_leaf":
        parsed["children"] = browse_children(code, day)
        parsed["taricUrl"] = taric_browse_url(code[:8], day)
    elif parsed["status"] == "ok":
        annotate_applicability(parsed["measures"], country)
    elif parsed["status"] == "unknown_page":
        raise UpstreamError("TARIC a returnat o pagina neasteptata. Incercati din nou.")
    TARIC_CACHE.set(cache_key, parsed)
    return parsed


def parse_id_list(value: str, pattern: str = r"\d+") -> list:
    items = [item.strip() for item in value.split(",") if item.strip()]
    if len(items) > 80:
        raise UserError("Prea multe elemente intr-o singura cerere.")
    for item in items:
        if not re.fullmatch(pattern, item):
            raise UserError(f"Element invalid: {item}")
    return items


def api_conditions(query: dict) -> dict:
    ids = parse_id_list(first(query, "ids"))
    day = parse_day(first(query, "date"))
    with ThreadPoolExecutor(max_workers=TARIC_WORKERS) as pool:
        results = list(pool.map(lambda measure_id: get_conditions(measure_id, day), ids))
    return {"conditions": dict(zip(ids, results))}


def api_addcodes(query: dict) -> dict:
    items = parse_id_list(first(query, "items"), r"[A-Z0-9]{4}:\d+")
    day = parse_day(first(query, "date"))
    pairs = [item.split(":", 1) for item in items]

    def describe(pair):
        code, measure_id = pair
        try:
            return get_additional_code_description(code, measure_id, day)
        except UpstreamError:
            return ""

    with ThreadPoolExecutor(max_workers=TARIC_WORKERS) as pool:
        descriptions = list(pool.map(describe, pairs))
    return {"codes": {code: description for (code, _), description in zip(pairs, descriptions)}}


API_ROUTES = {
    "/api/ping": api_ping,
    "/api/rates": api_rates,
    "/api/countries": api_countries,
    "/api/browse": api_browse,
    "/api/taric": api_taric,
    "/api/conditions": api_conditions,
    "/api/addcodes": api_addcodes,
}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


class Handler(BaseHTTPRequestHandler):
    server_version = "CalculatorTaxeImport/" + APP_VERSION

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        route = urllib.parse.unquote(parsed.path)
        try:
            if route.startswith("/api/"):
                handler = API_ROUTES.get(route)
                if handler is None:
                    self.send_json({"error": "Ruta necunoscuta."}, 404)
                    return
                self.send_json(handler(urllib.parse.parse_qs(parsed.query)))
            else:
                self.serve_static(route)
        except UserError as error:
            self.send_json({"error": str(error)}, 400)
        except UpstreamError as error:
            self.send_json({"error": str(error)}, 502)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass
        except Exception as error:  # noqa: BLE001 - raspuns JSON pentru orice eroare neprevazuta
            traceback.print_exc()
            self.send_json({"error": f"Eroare interna: {error}"}, 500)

    def send_json(self, payload, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_static(self, route: str) -> None:
        relative = route.lstrip("/") or "index.html"
        static_root = STATIC_DIR.resolve()
        target = (static_root / relative).resolve()
        if target != static_root and static_root not in target.parents:
            self.send_error(404)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            self.send_error(404)
            return
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES.get(target.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):  # noqa: A002 - semnatura din BaseHTTPRequestHandler
        if self.path.startswith("/api/"):
            sys.stdout.write(f"[{datetime.now():%H:%M:%S}] {format % args}\n")
            sys.stdout.flush()


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    # Pe Windows SO_REUSEADDR ar permite a doua pornire pe acelasi port; il dezactivam.
    allow_reuse_address = sys.platform != "win32"


def is_our_server(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://{LOCAL_HOST}:{port}/api/ping", timeout=2) as response:
            return json.loads(response.read().decode("utf-8")).get("app") == APP_ID
    except Exception:  # noqa: BLE001
        return False


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    parser = argparse.ArgumentParser(description="Calculator taxe import - server local")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true", help="nu deschide automat browserul")
    args = parser.parse_args()

    server = None
    for port in range(args.port, args.port + 10):
        if is_our_server(port):
            url = f"http://{LOCAL_HOST}:{port}/"
            print(f"Calculatorul ruleaza deja la {url}")
            if not args.no_browser:
                webbrowser.open(url)
            return
        try:
            server = AppServer((HOST, port), Handler)
            break
        except OSError:
            continue
    if server is None:
        print("Nu am gasit un port liber intre", args.port, "si", args.port + 9)
        sys.exit(1)

    url = f"http://{LOCAL_HOST}:{server.server_address[1]}/"
    print("=" * 64)
    print(f" Calculator taxe import {APP_VERSION} (TARIC RO + curs vamal customs.ro)")
    print(f" Deschide in browser: {url}")
    print(" Lasati aceasta fereastra deschisa cat folositi calculatorul.")
    print(" Pentru oprire: inchideti fereastra sau apasati Ctrl+C.")
    print("=" * 64)
    if not args.no_browser:
        threading.Timer(0.8, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
