/* global Calc */
/*
 * Interfata calculatorului: articole compacte (o taxa pe rand), panou fix cu garantia,
 * curs valutar si restrictii mutate jos. Toate calculele sunt facute de calc.js.
 */
(function () {
  "use strict";

  const STORAGE_KEY = "calculator-taxe-import:v1";
  const MAIN_CURRENCIES = ["EUR", "USD", "GBP", "CHF", "CNY", "TRY", "JPY"];
  const FALLBACK_CURRENCIES = ["EUR", "USD", "GBP", "CHF", "CNY", "TRY", "JPY", "CAD"];
  // Valute cotate pentru 100 de unitati (pe customs.ro: JPY100 = lei pentru 100 de yeni).
  const KNOWN_UNITS = { HUF: 100, JPY: 100, KRW: 100 };
  const CUSTOMS_RATES_PAGE = "https://www.customs.ro/info-publice/curs-valutar/pentru-determinarea-valorii-in-vama";
  const COUNTRY_ALIASES = { RS: "XS", UK: "GB" };
  const MONTHS = [
    "ianuarie", "februarie", "martie", "aprilie", "mai", "iunie",
    "iulie", "august", "septembrie", "octombrie", "noiembrie", "decembrie",
  ];
  const PERSISTED_FIELDS = [
    "code", "country", "value", "currency", "quantities", "costsBorder",
    "costsBorderCurrency", "costsAfter", "manualLines", "selection", "selectionKey",
  ];

  const state = {
    refDate: todayIso(),
    defaultVat: 21,
    compensatie: "",
    rates: null,
    ratesError: null,
    ratesLoading: false,
    rateOverrides: {},
    importedRates: {},
    showImport: false,
    countries: [],
    addcodeNames: {},
    articles: [],
    nextId: 1,
  };
  const views = new Map();
  const summaryRefs = {};
  const money = Calc.formatMoney;
  const num = Calc.formatNumber;

  // ------------------------------------------------------------------ utilitare

  function todayIso() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }

  function monthKey() {
    return state.refDate.slice(0, 7);
  }

  function formatDateRo(iso) {
    const [year, month, day] = String(iso || "").split("-");
    return day ? `${day}.${month}.${year}` : iso;
  }

  function digitsOnly(value) {
    return String(value || "").replace(/\D/g, "");
  }

  function shorten(text, length) {
    const value = String(text || "");
    return value.length > length ? `${value.slice(0, length - 1)}…` : value;
  }

  function settings() {
    return { defaultVat: state.defaultVat };
  }

  function wholeNumber(value) {
    return Number.isFinite(value) ? value.toLocaleString("en-US") : "–";
  }

  function h(tag, attributes, ...children) {
    const element = document.createElement(tag);
    Object.entries(attributes || {}).forEach(([name, value]) => {
      if (value == null || value === false) {
        return;
      }
      if (name === "class") {
        element.className = value;
      } else if (name.startsWith("on") && typeof value === "function") {
        element.addEventListener(name.slice(2), value);
      } else if (name === "value") {
        element.value = value;
      } else if (name === "checked" || name === "selected") {
        element[name] = Boolean(value);
      } else {
        element.setAttribute(name, value === true ? "" : value);
      }
    });
    children.flat(Infinity).forEach((child) => {
      if (child == null || child === false || child === "") {
        return;
      }
      element.append(child instanceof Node ? child : document.createTextNode(String(child)));
    });
    return element;
  }

  /** replaceChildren() transforma null in textul "null"; aici elementele goale sunt ignorate. */
  function setChildren(element, ...children) {
    element.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false && child !== ""));
  }

  function field(label, control, extraClass) {
    return h("label", { class: `field${extraClass ? ` ${extraClass}` : ""}` }, h("span", null, label), control);
  }

  async function api(path) {
    let response;
    try {
      response = await fetch(path, { cache: "no-store" });
    } catch (error) {
      showServerWarning(true);
      throw new Error("Serverul local nu răspunde. Porniți „Porneste calculator.bat”.");
    }
    showServerWarning(false);
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) {
      throw new Error((data && data.error) || `Eroare ${response.status}`);
    }
    return data;
  }

  function showServerWarning(visible) {
    const banner = document.getElementById("serverWarning");
    banner.hidden = !visible;
    banner.textContent = visible
      ? "Serverul local nu răspunde. Porniți „Porneste calculator.bat” din folderul aplicației și reîncărcați pagina."
      : "";
  }

  // ------------------------------------------------------------------ curs valutar (jos, inchis implicit)

  function overridesForMonth(create) {
    const key = monthKey();
    if (!state.rateOverrides[key] && create) {
      state.rateOverrides[key] = {};
    }
    return state.rateOverrides[key] || {};
  }

  function officialRate(code) {
    return state.rates ? state.rates.rates.find((rate) => rate.currency === code) || null : null;
  }

  function unitsFor(code) {
    const entry = officialRate(code);
    return entry ? entry.units : KNOWN_UNITS[code] || 1;
  }

  function rateFor(currency) {
    const code = String(currency || "").toUpperCase();
    if (!code || code === "RON") {
      return 1;
    }
    const entry = officialRate(code);
    const override = overridesForMonth(false)[code];
    if (override != null && override !== "") {
      const value = Calc.toNumber(override);
      if (Number.isFinite(value) && value > 0) {
        return value / unitsFor(code);
      }
    }
    return entry ? entry.perUnit : null;
  }

  function currencyCodes() {
    const available = state.rates ? state.rates.rates.map((rate) => rate.currency) : FALLBACK_CURRENCIES.slice();
    const main = MAIN_CURRENCIES.filter((code) => available.includes(code));
    const others = available.filter((code) => !MAIN_CURRENCIES.includes(code)).sort();
    return main.concat(others, ["RON"]);
  }

  function fillCurrencySelect(select, current) {
    const codes = currencyCodes();
    if (current && !codes.includes(current)) {
      codes.push(current);
    }
    select.replaceChildren(...codes.map((code) => h("option", { value: code, selected: code === current }, code)));
  }

  function refreshCurrencySelects() {
    state.articles.forEach((article) => {
      const view = views.get(article.id);
      if (view) {
        fillCurrencySelect(view.currencySelect, article.currency);
        fillCurrencySelect(view.borderCurrencySelect, article.costsBorderCurrency);
      }
    });
  }

  /** Valorile introduse manual care coincid cu cursul oficial nu mai sunt tratate ca modificari. */
  function pruneOverrides() {
    const key = monthKey();
    const map = state.rateOverrides[key];
    if (!map || !state.rates || state.rates.month !== key) {
      return;
    }
    Object.keys(map).forEach((code) => {
      const entry = officialRate(code);
      if (!String(map[code] || "").trim() || (entry && Calc.toNumber(map[code]) === entry.value)) {
        delete map[code];
      }
    });
    if (!Object.keys(map).length) {
      delete state.rateOverrides[key];
    }
    save();
  }

  function clearOverrides() {
    delete state.rateOverrides[monthKey()];
    save();
    renderRates();
    recalcAll();
  }

  function ratesSource(rates) {
    if (!rates) {
      return "";
    }
    return rates.imported ? `customs.ro, copiat din pagină pe ${formatDateRo(rates.importedAt)}` : "customs.ro";
  }

  function monthLabelFor(key) {
    const [year, month] = String(key || "").split("-").map(Number);
    return month ? `${MONTHS[month - 1]} ${year}` : key;
  }

  function useRates(rates) {
    state.rates = rates;
    state.ratesError = null;
    state.showImport = false;
    pruneOverrides();
    save();
    renderRates();
    refreshCurrencySelects();
    recalcAll();
  }

  /**
   * Pe Render (si oriunde in afara retelei vamale) www.customs.ro refuza serverul (Cloudflare).
   * Utilizatorul deschide pagina vamii in browser, copiaza tot (Ctrl+A, Ctrl+C) si lipeste aici.
   */
  function buildImportBox() {
    const label = monthLabelFor(monthKey());
    const message = h("div", { class: "import-message" });
    const area = h("textarea", {
      class: "rates-paste",
      rows: "2",
      spellcheck: "false",
      placeholder: `Lipiți aici (Ctrl+V) pagina de curs de pe customs.ro – ${label}`,
    });
    const apply = (text) => {
      if (!String(text || "").trim()) {
        message.textContent = "";
        return;
      }
      const parsed = Calc.parseCustomsRatesText(text);
      if (!parsed) {
        message.className = "import-message error";
        message.textContent = "Nu am găsit tabelul de curs în textul lipit. Pe pagina customs.ro apăsați Ctrl+A, "
          + "apoi Ctrl+C și lipiți din nou aici.";
        return;
      }
      const entry = {
        month: parsed.month,
        period: parsed.period,
        rates: parsed.rates,
        source: "customs.ro (copiat din pagină)",
        imported: true,
        importedAt: todayIso(),
      };
      state.importedRates[parsed.month] = entry;
      save();
      if (parsed.month !== monthKey()) {
        message.className = "import-message error";
        message.textContent = `Textul lipit are cursul pentru ${monthLabelFor(parsed.month)}, dar data calculului este în ${label}. `
          + `Pe customs.ro alegeți ${label} → „Aplica”, apoi copiați din nou.`;
        return;
      }
      useRates(entry);
    };
    area.addEventListener("paste", (event) => {
      const pasted = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
      if (pasted) {
        event.preventDefault();
        area.value = "";
        apply(pasted);
      }
    });
    area.addEventListener("input", () => apply(area.value));
    return h(
      "div",
      { class: "rates-import" },
      h("div", { class: "import-title" }, `Preluați cursul vamal pentru ${label} din pagina vămii:`),
      h(
        "ol",
        null,
        h("li", null, "Deschideți ", h("a", { href: CUSTOMS_RATES_PAGE, target: "_blank", rel: "noopener" }, "pagina de curs de pe customs.ro ↗"), "."),
        h("li", null, "Pe pagina customs.ro apăsați Ctrl+A, apoi Ctrl+C."),
        h("li", null, "Reveniți aici, dați click în căsuța de mai jos și apăsați Ctrl+V."),
      ),
      area,
      message,
    );
  }

  let ratesRequest = 0;

  async function loadRates(refresh) {
    const [year, month] = state.refDate.split("-").map(Number);
    const request = ++ratesRequest;
    state.ratesLoading = true;
    renderRates();
    try {
      const data = await api(`/api/rates?year=${year}&month=${month}${refresh ? "&refresh=1" : ""}`);
      if (request !== ratesRequest) {
        return;
      }
      state.rates = data;
      state.ratesError = null;
      pruneOverrides();
    } catch (error) {
      if (request !== ratesRequest) {
        return;
      }
      // Cursul copiat anterior din pagina customs.ro pentru aceasta luna (pastrat in browser).
      const imported = state.importedRates[monthKey()] || null;
      state.rates = imported;
      state.ratesError = imported ? null : error.message;
      pruneOverrides();
    }
    state.ratesLoading = false;
    renderRates();
    refreshCurrencySelects();
    recalcAll();
  }

  function renderRatesBadge() {
    const badge = document.getElementById("ratesBadge");
    const [year, month] = state.refDate.split("-").map(Number);
    const monthLabel = `${MONTHS[month - 1]} ${year}`;
    badge.className = "rates-badge";
    if (state.ratesLoading) {
      badge.textContent = "Curs vamal: se încarcă…";
      badge.title = "";
      return;
    }
    if (!state.rates) {
      badge.textContent = "Curs vamal indisponibil ⚠";
      badge.classList.add("error");
      badge.title = `${state.ratesError || ""}\nClick pentru a introduce cursul manual.`;
      return;
    }
    const overridden = Object.keys(overridesForMonth(false)).length > 0;
    badge.textContent = `Curs vamal ${monthLabel} ${overridden ? "(modificat)" : "✓"}`;
    if (overridden) {
      badge.classList.add("overridden");
    }
    const main = ["EUR", "USD", "GBP"].map((code) => `${code} ${Calc.formatRate(rateFor(code))}`).join(" · ");
    badge.title = `${main}\nValabil ${formatDateRo(state.rates.period.from)} – ${formatDateRo(state.rates.period.to)}`
      + ` · sursa: ${ratesSource(state.rates)}.`
      + "\nClick pentru toate valutele sau modificare manuală.";
  }

  function renderRates() {
    renderRatesBadge();
    const body = document.getElementById("ratesBody");
    const period = document.getElementById("ratesPeriod");
    const [year, month] = state.refDate.split("-").map(Number);
    const monthLabel = `${MONTHS[month - 1]} ${year}`;
    if (state.ratesLoading) {
      period.textContent = `– ${monthLabel}, se încarcă…`;
    } else if (state.rates) {
      period.textContent = `– ${monthLabel}, valabil ${formatDateRo(state.rates.period.from)} – ${formatDateRo(state.rates.period.to)}`
        + ` · sursa: ${ratesSource(state.rates)}`;
    } else {
      period.textContent = `– ${monthLabel}`;
    }

    const overrides = overridesForMonth(false);
    const entries = state.rates
      ? state.rates.rates.slice()
      : FALLBACK_CURRENCIES.map((currency) => ({ currency, units: KNOWN_UNITS[currency] || 1, value: null, perUnit: null }));
    entries.sort((first, second) => {
      const firstMain = MAIN_CURRENCIES.indexOf(first.currency);
      const secondMain = MAIN_CURRENCIES.indexOf(second.currency);
      if (firstMain >= 0 || secondMain >= 0) {
        return (firstMain < 0 ? 99 : firstMain) - (secondMain < 0 ? 99 : secondMain);
      }
      return first.currency.localeCompare(second.currency);
    });

    const grid = h("div", { class: "rates-grid" });
    const clearButton = h(
      "button",
      { type: "button", class: "link clear-overrides", onclick: clearOverrides },
      "Șterge modificările manuale",
    );
    clearButton.hidden = Object.keys(overrides).length === 0;
    entries.forEach((entry) => {
      const override = overrides[entry.currency];
      const overridden = override != null && override !== "";
      const input = h("input", {
        value: overridden ? override : entry.value != null ? String(entry.value) : "",
        inputmode: "decimal",
        placeholder: "curs",
        title: entry.units > 1 ? `RON pentru ${entry.units} ${entry.currency}` : `RON pentru 1 ${entry.currency}`,
      });
      const chip = h(
        "label",
        { class: `rate-chip${MAIN_CURRENCIES.includes(entry.currency) ? " main" : ""}${overridden ? " overridden" : ""}` },
        h("span", { class: "code" }, entry.currency),
        entry.units > 1 ? h("span", { class: "units" }, `/${entry.units}`) : null,
        input,
      );
      input.addEventListener("input", () => {
        const map = overridesForMonth(true);
        const typed = input.value.trim();
        if (!typed || (entry.value != null && Calc.toNumber(typed) === entry.value)) {
          delete map[entry.currency];
        } else {
          map[entry.currency] = typed;
        }
        chip.classList.toggle("overridden", entry.currency in map);
        clearButton.hidden = Object.keys(map).length === 0;
        renderRatesBadge();
        recalcAll();
        save();
      });
      grid.append(chip);
    });

    const showImport = !state.ratesLoading && (!state.rates || state.showImport);
    const reimport = state.rates && state.rates.imported && !state.showImport
      ? h(
        "button",
        {
          type: "button",
          class: "link",
          onclick: () => {
            state.showImport = true;
            renderRates();
          },
        },
        "Copiază din nou de pe customs.ro",
      )
      : null;
    setChildren(
      body,
      state.ratesError ? h("div", { class: "rates-error" }, state.ratesError) : null,
      showImport ? buildImportBox() : null,
      grid,
      h(
        "div",
        { class: "rates-note muted" },
        "Curs BNR din penultima miercuri a lunii anterioare (art. 146 din Regulamentul (UE) 2015/2447), preluat automat de pe customs.ro. ",
        "Valorile se pot modifica manual – câmpurile modificate apar cu galben.",
        clearButton,
        reimport,
      ),
    );
  }

  function openRatesPanel() {
    const details = document.getElementById("ratesDetails");
    details.open = true;
    details.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // ------------------------------------------------------------------ tari

  async function loadCountries() {
    try {
      const data = await api("/api/countries");
      state.countries = data.countries || [];
    } catch (error) {
      state.countries = [];
    }
    document.getElementById("countryList").replaceChildren(
      ...state.countries.map((country) => h("option", { value: `${country.code} - ${country.name}` })),
    );
    state.articles.forEach((article) => {
      const view = views.get(article.id);
      if (view && document.activeElement !== view.countryInput) {
        view.countryInput.value = countryDisplay(article.country);
      }
    });
  }

  function resolveCountry(text) {
    const raw = String(text || "").trim();
    if (!raw) {
      return "";
    }
    let code = raw.split(/\s+-\s+/)[0].trim().toUpperCase();
    code = COUNTRY_ALIASES[code] || code;
    if (!state.countries.length) {
      return /^[A-Z0-9]{2,4}$/.test(code) ? code : "";
    }
    if (state.countries.some((country) => country.code === code)) {
      return code;
    }
    const wanted = Calc.normalizeText(raw);
    const byName = state.countries.find((country) => Calc.normalizeText(country.name) === wanted)
      || state.countries.find((country) => Calc.normalizeText(country.name).startsWith(wanted));
    return byName ? byName.code : "";
  }

  function countryDisplay(code) {
    if (!code) {
      return "";
    }
    const country = state.countries.find((entry) => entry.code === code);
    return country ? `${country.code} - ${country.name}` : code;
  }

  // ------------------------------------------------------------------ articole

  function createArticle(data) {
    const article = Object.assign(
      {
        id: state.nextId++,
        code: "",
        country: "",
        value: "",
        currency: "USD",
        quantities: {},
        costsBorder: "",
        costsBorderCurrency: "EUR",
        costsAfter: "",
        manualLines: [],
        selection: null,
        selectionKey: null,
      },
      data || {},
    );
    Object.assign(article, {
      taric: null,
      model: null,
      children: null,
      childrenUrl: null,
      loading: false,
      error: null,
      info: null,
      conditions: {},
      conditionsLoading: new Set(),
      lookupKey: null,
      requestSeq: 0,
      lookupTimer: null,
      result: null,
    });
    if (!article.quantities || typeof article.quantities !== "object") {
      article.quantities = {};
    }
    if (!Array.isArray(article.manualLines)) {
      article.manualLines = [];
    }
    return article;
  }

  function addArticle(data, options) {
    const article = createArticle(data);
    state.articles.push(article);
    mountArticle(article);
    renumberArticles();
    recalcAll();
    save();
    if (options && options.focus) {
      views.get(article.id).codeInput.focus();
    }
    return article;
  }

  function removeArticle(article) {
    if (state.articles.length > 1 && !window.confirm("Ștergeți acest articol?")) {
      return;
    }
    state.articles = state.articles.filter((entry) => entry !== article);
    const view = views.get(article.id);
    view.root.remove();
    views.delete(article.id);
    if (!state.articles.length) {
      addArticle({}, { focus: true });
    }
    renumberArticles();
    recalcAll();
    save();
  }

  function duplicateArticle(article) {
    const copy = {};
    PERSISTED_FIELDS.forEach((name) => {
      copy[name] = JSON.parse(JSON.stringify(article[name] == null ? null : article[name]));
    });
    const created = addArticle(copy);
    lookupArticle(created);
  }

  function renumberArticles() {
    state.articles.forEach((article, index) => {
      views.get(article.id).title.textContent = `Articolul ${index + 1}`;
    });
  }

  function mountArticle(article) {
    const view = {};
    view.title = h("h3", null, "Articol");
    view.status = h("span", { class: "status" });
    view.desc = h("span", { class: "desc" });
    view.taricLink = h("a", { class: "taric-link", target: "_blank", rel: "noopener", hidden: true }, "Verifică în TARIC ↗");
    view.codeInput = h("input", {
      value: article.code,
      placeholder: "ex. 7210708091",
      inputmode: "numeric",
      autocomplete: "off",
      maxlength: "16",
    });
    view.countryInput = h("input", {
      list: "countryList",
      value: countryDisplay(article.country),
      placeholder: "ex. CN - China",
      autocomplete: "off",
    });
    view.valueInput = h("input", { value: article.value, placeholder: "0.00", inputmode: "decimal", autocomplete: "off", class: "num" });
    view.currencySelect = h("select");
    view.conversion = h("span", { class: "conversion" });
    view.quantities = h("div", { class: "quantities" });
    view.searchButton = h("button", { type: "button", class: "primary", title: "Caută din nou în TARIC" }, "Caută");
    view.children = h("div", { class: "children", hidden: true });
    view.lines = h("div", { class: "lines" });
    view.warnings = h("ul", { class: "warnings" });
    view.total = h("span", { class: "article-total" });
    view.advancedToggle = h("button", { type: "button", class: "link small", title: "Transport, asigurare și taxe introduse manual" }, "Ajustări");
    fillCurrencySelect(view.currencySelect, article.currency);
    view.advanced = buildAdvanced(article, view);

    view.codeInput.addEventListener("input", () => {
      article.code = view.codeInput.value;
      save();
      if (digitsOnly(article.code).length === 10) {
        scheduleLookup(article, 350);
      }
    });
    view.codeInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        lookupArticle(article, { force: true });
      }
    });

    const applyCountry = () => {
      const typed = view.countryInput.value.trim();
      const resolved = resolveCountry(typed);
      article.country = resolved || typed.toUpperCase();
      view.countryInput.classList.toggle("invalid", Boolean(typed) && !resolved);
      save();
      return resolved;
    };
    view.countryInput.addEventListener("change", () => {
      if (applyCountry()) {
        view.countryInput.value = countryDisplay(article.country);
        scheduleLookup(article, 100);
      }
    });
    view.countryInput.addEventListener("input", () => {
      if (/^[A-Z0-9]{2,4} - /.test(view.countryInput.value) && applyCountry()) {
        scheduleLookup(article, 100);
      }
    });
    view.countryInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && applyCountry()) {
        view.countryInput.value = countryDisplay(article.country);
        lookupArticle(article, { force: true });
      }
    });
    view.valueInput.addEventListener("input", () => {
      article.value = view.valueInput.value;
      recalcAll();
      save();
    });
    view.currencySelect.addEventListener("change", () => {
      article.currency = view.currencySelect.value;
      recalcAll();
      save();
    });
    view.searchButton.addEventListener("click", () => {
      applyCountry();
      lookupArticle(article, { force: true });
    });
    view.advancedToggle.addEventListener("click", () => {
      view.advanced.hidden = !view.advanced.hidden;
      view.advancedToggle.classList.toggle("active", !view.advanced.hidden);
    });

    view.root = h(
      "article",
      { class: "card article" },
      h(
        "div",
        { class: "card-head" },
        view.title,
        view.status,
        view.desc,
        view.taricLink,
        h("button", { type: "button", class: "icon", title: "Duplică articolul", onclick: () => duplicateArticle(article) }, "⧉"),
        h("button", { type: "button", class: "icon danger", title: "Șterge articolul", onclick: () => removeArticle(article) }, "✕"),
      ),
      h(
        "div",
        { class: "inputs-row" },
        field("Cod TARIC", view.codeInput, "f-code"),
        field("Țara de origine", view.countryInput, "f-country"),
        field("Valoare factură", view.valueInput, "f-value"),
        field("Moneda", view.currencySelect, "f-currency"),
        view.conversion,
        view.quantities,
        h("span", { class: "spacer" }),
        view.searchButton,
      ),
      view.children,
      view.lines,
      h("div", { class: "card-foot" }, view.advancedToggle, view.warnings, view.total),
      view.advanced,
    );
    views.set(article.id, view);
    document.getElementById("articles").append(view.root);
    renderArticleTaric(article);
  }

  function buildAdvanced(article, view) {
    const borderInput = h("input", { value: article.costsBorder, placeholder: "0.00", inputmode: "decimal", class: "num" });
    const borderCurrency = h("select");
    fillCurrencySelect(borderCurrency, article.costsBorderCurrency);
    view.borderCurrencySelect = borderCurrency;
    const afterInput = h("input", { value: article.costsAfter, placeholder: "0.00", inputmode: "decimal", class: "num" });
    borderInput.addEventListener("input", () => {
      article.costsBorder = borderInput.value;
      recalcAll();
      save();
    });
    borderCurrency.addEventListener("change", () => {
      article.costsBorderCurrency = borderCurrency.value;
      recalcAll();
      save();
    });
    afterInput.addEventListener("input", () => {
      article.costsAfter = afterInput.value;
      recalcAll();
      save();
    });

    view.manualList = h("div", { class: "manual-lines" });
    const addManual = h("button", {
      type: "button",
      class: "secondary",
      onclick: () => {
        article.manualLines.push({ category: "antidumping", label: "", expression: "" });
        renderManualLines(article, view);
        recalcAll();
        save();
      },
    }, "+ Adaugă taxă manuală");

    const panel = h(
      "div",
      { class: "advanced-panel" },
      h(
        "div",
        { class: "advanced-row" },
        field("Transport + asigurare până la frontiera UE", borderInput),
        field("Moneda", borderCurrency),
        field("Cheltuieli după frontieră, RON (doar baza TVA)", afterInput),
      ),
      h(
        "div",
        { class: "manual-help muted" },
        "Taxe introduse manual (când TARIC nu are datele sau pentru corecții). Exemple: 3.7 % · 57.28 EUR/p/st · 4674 RON/100 kg · 1500 RON",
      ),
      view.manualList,
      h("div", null, addManual),
    );
    const hasValues = Calc.toNumber(article.costsBorder) || Calc.toNumber(article.costsAfter) || article.manualLines.length;
    panel.hidden = !hasValues;
    view.advancedToggle.classList.toggle("active", Boolean(hasValues));
    renderManualLines(article, view);
    return panel;
  }

  function renderManualLines(article, view) {
    view.manualList.replaceChildren(
      ...article.manualLines.map((line, index) => {
        const category = h("select");
        Calc.CATEGORY_ORDER.forEach((value) => {
          category.append(h("option", { value, selected: line.category === value }, Calc.CATEGORY_LABELS[value]));
        });
        category.addEventListener("change", () => {
          line.category = category.value;
          recalcAll();
          save();
        });
        const label = h("input", { value: line.label || "", placeholder: "Denumire (opțional)" });
        label.addEventListener("input", () => {
          line.label = label.value;
          recalcAll();
          save();
        });
        const expression = h("input", { value: line.expression || "", placeholder: "ex. 86.5 %" });
        expression.addEventListener("input", () => {
          line.expression = expression.value;
          recalcAll();
          save();
        });
        const remove = h("button", {
          type: "button",
          class: "icon danger",
          title: "Șterge",
          onclick: () => {
            article.manualLines.splice(index, 1);
            renderManualLines(article, view);
            recalcAll();
            save();
          },
        }, "✕");
        return h("div", { class: "manual-line" }, category, label, expression, remove);
      }),
    );
  }

  // ------------------------------------------------------------------ cautare TARIC

  function scheduleLookup(article, delay) {
    clearTimeout(article.lookupTimer);
    article.lookupTimer = setTimeout(() => lookupArticle(article), delay);
  }

  async function lookupArticle(article, options) {
    const force = Boolean(options && options.force);
    clearTimeout(article.lookupTimer);
    const code = digitsOnly(article.code);
    const country = resolveCountry(article.country);
    article.info = null;
    if (!code) {
      renderArticleTaric(article);
      return;
    }
    if (code.length < 10 && !force) {
      article.info = "Cod incomplet – apăsați „Caută” pentru subpoziții.";
      renderArticleTaric(article);
      return;
    }
    if (!country) {
      article.info = article.country ? "Țară necunoscută – alegeți din listă (ex. CN - China)." : "Alegeți țara de origine.";
      renderArticleTaric(article);
      return;
    }
    const key = `${code}|${country}|${state.refDate}`;
    if (!force && article.lookupKey === key && (article.taric || article.children)) {
      return;
    }

    const sequence = ++article.requestSeq;
    article.loading = true;
    article.error = null;
    renderArticleTaric(article);
    try {
      const data = await api(`/api/taric?code=${code}&country=${encodeURIComponent(country)}&date=${state.refDate}`);
      if (sequence !== article.requestSeq) {
        return;
      }
      article.lookupKey = key;
      article.conditions = {};
      article.conditionsLoading = new Set();
      if (data.status === "ok") {
        const previousVat = article.selection ? article.selection.vatRate : undefined;
        article.taric = data;
        article.children = null;
        article.model = Calc.buildModel(data);
        const saved = article.selectionKey === key ? article.selection : null;
        article.selection = Calc.mergeSelection(article.model, saved, settings());
        if (!saved && previousVat != null) {
          article.selection.vatRate = previousVat;
        }
        article.selectionKey = key;
        ensureConditions(article);
        loadAddcodes(article);
      } else if (data.status === "not_leaf") {
        article.taric = null;
        article.model = null;
        article.children = data.children || [];
        article.childrenUrl = data.taricUrl || null;
      } else {
        article.taric = null;
        article.model = null;
        article.children = null;
        article.error = `Codul ${code} nu există în TARIC la data ${formatDateRo(state.refDate)}.`;
      }
    } catch (error) {
      if (sequence !== article.requestSeq) {
        return;
      }
      article.taric = null;
      article.model = null;
      article.children = null;
      article.error = error.message;
    }
    article.loading = false;
    renderArticleTaric(article);
    recalcAll();
    save();
  }

  function selectChild(article, child) {
    const view = views.get(article.id);
    article.code = child.code;
    view.codeInput.value = child.code;
    save();
    lookupArticle(article, { force: true });
  }

  function neededConditionIds(article) {
    const model = article.model;
    const selection = article.selection;
    const ids = new Set();
    const consider = (measure) => {
      if (
        measure.hasConditions
        && !measure.expression
        && measure.measureId
        && !article.conditions[measure.measureId]
        && !article.conditionsLoading.has(measure.measureId)
      ) {
        ids.add(measure.measureId);
      }
    };
    model.dutyOptions.forEach(consider);
    model.additional.forEach(consider);
    Calc.antidumpingMeasuresFor(model, selection.adCode).forEach(consider);
    Calc.exciseMeasuresFor(model, selection.exciseCode).forEach(consider);
    model.other.forEach(consider);
    return Array.from(ids);
  }

  function ensureConditions(article) {
    if (!article.model || !article.selection) {
      return;
    }
    const ids = neededConditionIds(article);
    if (ids.length) {
      loadConditions(article, ids);
    }
  }

  async function loadConditions(article, ids) {
    const lookupKey = article.lookupKey;
    const pending = article.conditionsLoading;
    ids.forEach((id) => pending.add(id));
    try {
      for (let index = 0; index < ids.length; index += 40) {
        const chunk = ids.slice(index, index + 40);
        const data = await api(`/api/conditions?ids=${chunk.join(",")}&date=${state.refDate}`);
        if (article.lookupKey !== lookupKey) {
          return;
        }
        Object.assign(article.conditions, data.conditions);
      }
    } catch (error) {
      if (article.lookupKey === lookupKey) {
        ids.forEach((id) => {
          if (!article.conditions[id]) {
            article.conditions[id] = [];
          }
        });
      }
    } finally {
      ids.forEach((id) => pending.delete(id));
    }
    recalcAll();
  }

  async function loadAddcodes(article) {
    const model = article.model;
    const items = [];
    const seen = new Set();
    [].concat(model.antidumping, model.excise, model.vat, model.dutyOptions, model.additional, model.other).forEach((measure) => {
      const code = measure.additionalCode;
      if (code && measure.measureId && !(code in state.addcodeNames) && !seen.has(code)) {
        seen.add(code);
        items.push(`${code}:${measure.measureId}`);
      }
    });
    if (!items.length) {
      return;
    }
    try {
      for (let index = 0; index < items.length; index += 40) {
        const chunk = items.slice(index, index + 40);
        const data = await api(`/api/addcodes?items=${chunk.join(",")}&date=${state.refDate}`);
        Object.assign(state.addcodeNames, data.codes || {});
      }
    } catch (error) {
      // denumirile codurilor aditionale sunt doar informative
    }
    recalcAll();
  }

  // ------------------------------------------------------------------ afisare articol: antet, subpozitii, cantitati

  function renderArticleTaric(article) {
    const view = views.get(article.id);
    if (!view) {
      return;
    }
    view.status.className = "status";
    view.status.title = "";
    if (article.loading) {
      view.status.textContent = "Se caută în TARIC…";
      view.status.classList.add("loading");
    } else if (article.error) {
      view.status.textContent = article.error;
      view.status.title = article.error;
      view.status.classList.add("error");
    } else if (article.taric) {
      view.status.textContent = `✓ TARIC ${formatDateRo(article.taric.date)}`;
      view.status.classList.add("ok");
    } else if (article.children) {
      view.status.textContent = "Alegeți subpoziția:";
    } else {
      view.status.textContent = article.info || "";
    }

    if (article.taric) {
      const taric = article.taric;
      setChildren(view.desc, h("strong", null, taric.code), " ", taric.description);
      view.desc.title = `${taric.code} ${taric.description}${taric.supplementaryUnit ? `\nUnitate suplimentară: ${taric.supplementaryUnit}` : ""}`;
    } else {
      setChildren(view.desc);
      view.desc.title = "";
    }
    const link = article.taric ? article.taric.taricUrl : article.childrenUrl;
    view.taricLink.hidden = !link;
    if (link) {
      view.taricLink.href = link;
    }

    if (article.children) {
      view.children.hidden = false;
      const list = h("div", { class: "children-list" });
      if (!article.children.length) {
        list.append(h("span", { class: "muted" }, "Nu am găsit subpoziții."));
      }
      article.children.forEach((child) => {
        list.append(h(
          "button",
          {
            type: "button",
            class: "child",
            style: `margin-left:${Math.max(0, child.level - 1) * 14}px`,
            title: child.isTaricCode ? "Alege acest cod" : "Deschide subpozițiile",
            onclick: () => selectChild(article, child),
          },
          h("span", { class: "child-code" }, child.code),
          child.description,
        ));
      });
      setChildren(
        view.children,
        h("div", null, h("strong", null, `Codul ${digitsOnly(article.code)} nu este final. `), "Alegeți codul TARIC:"),
        list,
      );
    } else {
      view.children.hidden = true;
      view.children.replaceChildren();
    }
  }

  function renderQuantities(article) {
    const view = views.get(article.id);
    const units = (article.result && article.result.neededUnits) || [];
    const signature = units.map((unit) => unit.key).join("|");
    if (signature === view.quantitySignature) {
      return;
    }
    view.quantitySignature = signature;
    setChildren(
      view.quantities,
      ...units.map((unit) => {
        const input = h("input", { value: article.quantities[unit.key] || "", inputmode: "decimal", class: "num", placeholder: "0" });
        input.addEventListener("input", () => {
          article.quantities[unit.key] = input.value;
          recalcAll();
          save();
        });
        return field(unit.label, input, "f-qty");
      }),
    );
  }

  // ------------------------------------------------------------------ afisare articol: liniile cu taxe

  function describeArea(measure) {
    const exclusions = measure.exclusions && measure.exclusions.length ? ` (excl. ${measure.exclusions.join(", ")})` : "";
    return `${measure.area}${exclusions}`;
  }

  function measureTooltip(measure) {
    const parts = [Calc.measureLabel(measure), describeArea(measure)];
    if (measure.regulation) {
      parts.push(`Regulament ${measure.regulation}`);
    }
    if (measure.endDate) {
      parts.push(`Data de sfârșit: ${measure.endDate}`);
    }
    if (measure.hasConditions) {
      parts.push("Măsură cu condiții (certificate/documente) în TARIC");
    }
    if (measure.category === "dutyAlternative") {
      parts.push("Se aplică doar dacă sunt îndeplinite condițiile (dovadă de origine, contingent disponibil, destinație finală).");
    }
    if (measure.category === "ecommerce") {
      parts.push("Privește doar comerțul electronic / trimiterile de valoare mică – nu este bifată implicit.");
    }
    return parts.join("\n");
  }

  function shortMeasureName(measure) {
    const name = Calc.normalizeText(measure.name);
    const provisional = name.includes("provizori") ? " prov." : "";
    if (name.includes("anti-dumping") || name.includes("antidumping")) {
      return `AD${provisional}`;
    }
    if (name.includes("compensati")) {
      return `Comp.${provisional}`;
    }
    return shorten(measure.name, 18);
  }

  function conditionLabel(option) {
    let text = option.condition
      .replace(/^Prezentarea unui (certificat\/licenţă\/document|document anti-dumping\/de compensaţie)\s*/i, "")
      .replace(/^-\s*/, "");
    if (option.notFulfilled) {
      text = "Condiție neîndeplinită";
    }
    const result = option.notApplied ? "nu se aplică" : option.amount || "–";
    return `${shorten(text, 46)} → ${result}`;
  }

  function editOverride(article, measure) {
    const selection = article.selection;
    const current = selection.overrides[measure.key]
      || Calc.resolveExpression(measure, selection, article.conditions).expression
      || "";
    const answer = window.prompt(
      `Rata pentru „${Calc.measureLabel(measure)}”.\n`
        + "Exemple: 13.6 %   ·   57.28 EUR/p/st   ·   4674 RON/100 kg   ·   1500 RON\n"
        + "Lăsați gol pentru a reveni la valoarea din TARIC.",
      current,
    );
    if (answer === null) {
      return;
    }
    if (answer.trim() === "") {
      delete selection.overrides[measure.key];
    } else {
      selection.overrides[measure.key] = answer.trim();
    }
    recalcAll();
    save();
  }

  function editButton(article, measure) {
    return h("button", { type: "button", class: "edit", title: "Modifică manual rata", onclick: () => editOverride(article, measure) }, "✎");
  }

  /** Rata unei masuri (din TARIC, din conditii sau modificata manual) + butonul de modificare. */
  function rateParts(article, measure, resolvedLine) {
    const selection = article.selection;
    const override = selection.overrides[measure.key];
    const hasOverride = override != null && String(override).trim() !== "";
    let text = resolvedLine ? resolvedLine.expression : measure.expression;
    let badge = null;
    if (!hasOverride && measure.hasConditions && !measure.expression) {
      const options = article.conditions[measure.measureId];
      if (!options) {
        text = "…";
      } else if (options.length) {
        const resolved = Calc.resolveExpression(measure, selection, article.conditions);
        text = resolved.expression || "0";
        if (measure.category === "antidumping" && resolved.option && resolved.option.certificate) {
          badge = h("span", { class: "badge", title: resolved.option.condition }, resolved.option.certificate);
        }
      }
    }
    return [
      h("span", { class: `expr${hasOverride ? " overridden" : ""}`, title: hasOverride ? "Rată modificată manual" : null }, text || "—"),
      badge,
      editButton(article, measure),
    ];
  }

  /** Selector de conditie pentru masurile conditionate (ex. Y155 – export din Rusia/Belarus). */
  function conditionSelect(article, measure) {
    const selection = article.selection;
    const override = selection.overrides[measure.key];
    if ((override != null && String(override).trim() !== "") || !measure.hasConditions || measure.expression) {
      return null;
    }
    const options = article.conditions[measure.measureId];
    if (!options || !options.length) {
      return null;
    }
    const resolved = Calc.resolveExpression(measure, selection, article.conditions);
    const select = h("select", {
      class: "cond-select",
      title: "Condiția din TARIC",
      onchange: (event) => {
        selection.conditionChoice[measure.key] = Number(event.target.value);
        recalcAll();
        save();
      },
    });
    options.forEach((option, index) => {
      select.append(h("option", { value: String(index), selected: index === resolved.optionIndex }, conditionLabel(option)));
    });
    return select;
  }

  function line(label, content, rate, amount, extraClass) {
    return h(
      "div",
      { class: `line${extraClass ? ` ${extraClass}` : ""}` },
      h("div", { class: "cat" }, label || ""),
      h("div", { class: "content" }, content),
      h("div", { class: "rate" }, rate),
      h("div", { class: "amount" }, amount),
    );
  }

  function measureName(measure) {
    return [
      h("span", { class: "name" }, Calc.measureLabel(measure)),
      measure.areaIsCountry ? h("span", { class: "where" }, measure.area) : null,
    ];
  }

  function addcodeLabel(code, residualHint) {
    const description = state.addcodeNames[code];
    let label = code;
    if (residualHint && /999$/.test(code)) {
      label += " – toate celelalte companii";
    } else if (description) {
      label += ` – ${shorten(description, 60)}`;
    }
    return label;
  }

  function renderMeasures(article) {
    const view = views.get(article.id);
    const selection = article.selection;
    const result = article.result;
    if (!selection || !result) {
      view.lines.replaceChildren();
      return;
    }
    const model = article.model || Calc.emptyModel();
    const lineByKey = new Map(result.lines.filter((entry) => entry.key).map((entry) => [entry.key, entry]));
    const rows = [];
    const changed = () => {
      ensureConditions(article);
      recalcAll();
      save();
    };

    // Taxa vamala: taxa pentru tara terta + variante (contingent, preferinta, suspendare)
    model.dutyOptions.forEach((measure, index) => {
      const selected = selection.dutyKey === measure.key;
      const radio = h("input", {
        type: "radio",
        name: `duty-${article.id}`,
        checked: selected,
        onchange: () => {
          selection.dutyKey = measure.key;
          changed();
        },
      });
      const entry = lineByKey.get(measure.key);
      rows.push(line(
        index === 0 ? "Taxa vamală" : "",
        [h("label", { class: "opt", title: measureTooltip(measure) }, radio, measureName(measure))],
        selected ? rateParts(article, measure, entry) : [h("span", { class: "expr" }, measure.expression || "—"), h("span", { class: "edit-spacer" })],
        selected && entry ? money(entry.amount) : "",
        selected ? null : "inactive",
      ));
    });

    // Taxe aditionale / salvgardare (bifabile)
    model.additional.forEach((measure, index) => {
      const included = Calc.isIncluded(measure, selection);
      const checkbox = h("input", {
        type: "checkbox",
        checked: included,
        onchange: (event) => {
          selection.include[measure.key] = event.target.checked;
          changed();
        },
      });
      const entry = lineByKey.get(measure.key);
      rows.push(line(
        index === 0 ? "Taxe adiționale" : "",
        [h("label", { class: "opt", title: measureTooltip(measure) }, checkbox, measureName(measure)), included ? conditionSelect(article, measure) : null],
        included ? rateParts(article, measure, entry) : [h("span", { class: "expr" }, measure.expression || "—"), h("span", { class: "edit-spacer" })],
        included && entry ? money(entry.amount) : "",
        included ? null : "inactive",
      ));
    });

    // Anti-dumping + compensatorii: un singur rand, cumulat pentru codul aditional ales
    if (model.antidumping.length) {
      const realCodes = model.adCodes.filter(Boolean);
      const codeSelect = h("select", {
        title: "Codul adițional al producătorului (…999 = toate celelalte companii)",
        onchange: (event) => {
          selection.adCode = event.target.value;
          changed();
        },
      });
      realCodes.forEach((code) => {
        codeSelect.append(h("option", { value: code, selected: selection.adCode === code }, addcodeLabel(code, true)));
      });
      if (!realCodes.length) {
        codeSelect.append(h("option", { value: "", selected: selection.adCode === "" }, "Se aplică"));
      }
      codeSelect.append(h("option", { value: Calc.NONE, selected: selection.adCode === Calc.NONE }, "— nu se aplică —"));
      const measures = Calc.antidumpingMeasuresFor(model, selection.adCode);
      const content = [codeSelect];
      if (measures.some((measure) => measure.hasConditions && !measure.expression)) {
        const certificate = h("input", {
          type: "checkbox",
          checked: selection.adCertificate !== false,
          onchange: (event) => {
            selection.adCertificate = event.target.checked;
            recalcAll();
            save();
          },
        });
        content.push(h("label", { class: "inline", title: "Factură conformă cu declarația producătorului (document D008)" }, certificate, "factură D008"));
      }
      const rate = [];
      measures.forEach((measure, index) => {
        if (index) {
          rate.push(h("span", { class: "plus" }, "+"));
        }
        rate.push(h(
          "span",
          { class: "chip-rate", title: measureTooltip(measure) },
          h("span", { class: "chip-label" }, shortMeasureName(measure)),
          rateParts(article, measure, lineByKey.get(measure.key)),
        ));
      });
      const category = result.categories.antidumping;
      if (measures.length > 1 && category.percent != null) {
        rate.push(h("span", { class: "eq" }, `= ${num(category.percent)} %`));
      }
      if (!measures.length) {
        rate.push(h("span", { class: "muted" }, "—"));
      }
      rows.push(line("Anti-dumping", content, rate, measures.length ? money(category.amount) : "", "ad-line"));
    }

    // Accize (masura nationala)
    if (model.excise.length) {
      const realCodes = model.exciseCodes.filter(Boolean);
      const codeSelect = h("select", {
        title: "Categoria de acciză (cod adițional TARIC)",
        onchange: (event) => {
          selection.exciseCode = event.target.value;
          changed();
        },
      });
      realCodes.forEach((code) => {
        codeSelect.append(h("option", { value: code, selected: selection.exciseCode === code }, addcodeLabel(code, false)));
      });
      if (!realCodes.length) {
        codeSelect.append(h("option", { value: "", selected: selection.exciseCode === "" }, "Se aplică"));
      }
      codeSelect.append(h("option", { value: Calc.NONE, selected: selection.exciseCode === Calc.NONE }, "— fără accize —"));
      const measures = Calc.exciseMeasuresFor(model, selection.exciseCode);
      if (!measures.length) {
        rows.push(line("Accize", codeSelect, h("span", { class: "muted" }, "—"), "", "inactive"));
      }
      measures.forEach((measure, index) => {
        const entry = lineByKey.get(measure.key);
        rows.push(line(
          index === 0 ? "Accize" : "",
          index === 0 ? codeSelect : h("span", { class: "name", title: measureTooltip(measure) }, Calc.measureLabel(measure)),
          rateParts(article, measure, entry),
          entry ? money(entry.amount) : "",
        ));
      });
    }

    // Alte taxe (bifabile; cele pentru comert electronic sunt debifate implicit)
    model.other.concat(model.ecommerce).forEach((measure, index) => {
      const included = Calc.isIncluded(measure, selection);
      const checkbox = h("input", {
        type: "checkbox",
        checked: included,
        onchange: (event) => {
          selection.include[measure.key] = event.target.checked;
          changed();
        },
      });
      const entry = lineByKey.get(measure.key);
      rows.push(line(
        index === 0 ? "Alte taxe" : "",
        [h("label", { class: "opt", title: measureTooltip(measure) }, checkbox, measureName(measure)), included ? conditionSelect(article, measure) : null],
        included ? rateParts(article, measure, entry) : [h("span", { class: "expr" }, measure.expression || "—"), h("span", { class: "edit-spacer" })],
        included && entry ? money(entry.amount) : "",
        included ? null : "inactive",
      ));
    });

    // Taxe introduse manual (din „Ajustări”)
    result.lines.filter((entry) => entry.manual).forEach((entry, index) => {
      rows.push(line(
        index === 0 ? "Manual" : "",
        h("span", { class: "name" }, `${Calc.CATEGORY_LABELS[entry.category]}: ${entry.label}`),
        h("span", { class: "expr" }, entry.expression || "—"),
        money(entry.amount),
        "manual",
      ));
    });

    // TVA
    const vatSelect = h("select", {
      title: "Cota de TVA",
      onchange: (event) => {
        selection.vatRate = Calc.toNumber(event.target.value);
        recalcAll();
        save();
      },
    });
    const currentVat = Calc.toNumber(selection.vatRate);
    Calc.vatOptions(model).forEach((option) => {
      vatSelect.append(h("option", { value: String(option.rate), selected: currentVat === option.rate }, option.label));
    });
    const taricRates = Array.from(new Set(model.vat.map((measure) => measure.parsed.percent).filter((value) => value != null)));
    const vatHint = taricRates.length && !taricRates.includes(currentVat)
      ? h("span", { class: "hint", title: "Vama solicită de regulă 21 % pentru garanție" }, `TARIC: ${taricRates.map((rate) => `${num(rate)} %`).join(" / ")}`)
      : null;
    rows.push(line(
      "TVA",
      [vatSelect, vatHint],
      h("span", { class: "muted small" }, `bază ${money(result.vatBase)}`),
      money(result.vat),
    ));

    view.lines.replaceChildren(...rows);
  }

  function renderArticleResult(article) {
    const view = views.get(article.id);
    const result = article.result;
    if (!result) {
      setChildren(view.conversion);
      setChildren(view.total);
      view.warnings.replaceChildren();
      return;
    }
    if (Number.isFinite(result.invoiceValue) && result.invoiceRate && result.currency !== "RON") {
      setChildren(
        view.conversion,
        `× ${Calc.formatRate(result.invoiceRate)} = `,
        h("strong", null, money(result.customsValue)),
        " RON",
        result.borderCostsRon ? ` (incl. costuri ${money(result.borderCostsRon)})` : "",
      );
    } else {
      setChildren(view.conversion);
    }
    const amounts = Calc.guaranteeAmounts(result.guarantee, rateFor("EUR"));
    setChildren(
      view.total,
      h("span", { class: "label" }, "Garanție articol: "),
      `${wholeNumber(amounts.ron)} RON`,
      Number.isFinite(amounts.eur) ? h("span", { class: "eur" }, ` · ${wholeNumber(amounts.eur)} EUR`) : null,
    );
    view.total.title = `Exact ${money(result.guarantee)} RON, rotunjit la leu`
      + (Number.isFinite(amounts.eurExact) ? `; ${wholeNumber(amounts.ron)} RON ÷ ${Calc.formatRate(amounts.eurRate)} = ${money(amounts.eurExact)} EUR` : "");

    const messages = result.warnings.slice();
    if (!article.taric && digitsOnly(article.code)) {
      messages.unshift("Măsurile TARIC nu sunt încărcate – momentan sunt calculate doar TVA-ul și taxele introduse manual.");
    }
    view.warnings.replaceChildren(...messages.map((message) => h("li", null, message)));
  }

  // ------------------------------------------------------------------ restrictii (jos, inchis implicit)

  function renderRestrictions() {
    const body = document.getElementById("infoBody");
    let count = 0;
    const blocks = [];
    state.articles.forEach((article, index) => {
      if (!article.model) {
        return;
      }
      const restrictions = article.model.restrictions;
      const notApplicable = article.model.notApplicable;
      if (!restrictions.length && !notApplicable.length) {
        return;
      }
      count += restrictions.length;
      blocks.push(h(
        "div",
        { class: "info-article" },
        h("strong", null, `Articolul ${index + 1} – ${article.taric ? article.taric.code : digitsOnly(article.code)}`),
        h(
          "ul",
          null,
          ...restrictions.map((measure) => h("li", null, `${measure.name} – ${describeArea(measure)}${measure.regulation ? ` · ${measure.regulation}` : ""}`)),
          ...notApplicable.map((measure) => h("li", null, `[nu se aplică originii] ${Calc.measureLabel(measure)} ${measure.expression || ""} – ${measure.notApplicableReason}`)),
        ),
      ));
    });
    if (!blocks.length) {
      blocks.push(h("div", { class: "muted small" }, "Nicio restricție sau control pentru articolele curente."));
    }
    setChildren(body, ...blocks);
    document.getElementById("infoCount").textContent = count ? `(${count})` : "";
  }

  // ------------------------------------------------------------------ recalculare si rezumat

  function articleInput(article) {
    return {
      value: article.value,
      currency: article.currency,
      quantities: article.quantities,
      costsBorder: article.costsBorder,
      costsBorderCurrency: article.costsBorderCurrency,
      costsAfter: article.costsAfter,
      manualLines: article.manualLines,
    };
  }

  function ensureSelectionShape(article) {
    const model = article.model || Calc.emptyModel();
    if (!article.selection) {
      article.selection = Calc.defaultSelection(model, settings());
    }
    ["include", "conditionChoice", "overrides"].forEach((name) => {
      if (!article.selection[name] || typeof article.selection[name] !== "object") {
        article.selection[name] = {};
      }
    });
    if (!Number.isFinite(Calc.toNumber(article.selection.vatRate))) {
      article.selection.vatRate = state.defaultVat;
    }
  }

  function recalcAll() {
    state.articles.forEach((article) => {
      ensureSelectionShape(article);
      article.result = Calc.computeArticle({
        input: articleInput(article),
        model: article.model || Calc.emptyModel(),
        selection: article.selection,
        conditions: article.conditions,
        fx: rateFor,
      });
      renderQuantities(article);
      renderMeasures(article);
      renderArticleResult(article);
    });
    renderSummary();
    renderRestrictions();
  }

  function summaryCategories() {
    return Calc.CATEGORY_ORDER.filter(
      (category) => category === "duty"
        || category === "antidumping"
        || state.articles.some((article) => article.result && article.result.categories[category].lines.length),
    );
  }

  function summaryData() {
    const categories = summaryCategories();
    const rows = state.articles.map((article, index) => {
      const result = article.result;
      return {
        id: article.id,
        number: index + 1,
        code: digitsOnly(article.code),
        country: resolveCountry(article.country) || article.country,
        invoice: Number.isFinite(result.invoiceValue) ? result.invoiceValue : 0,
        currency: result.currency,
        rate: result.invoiceRate,
        customsValue: result.customsValue,
        amounts: categories.map((category) => result.categories[category].amount),
        percents: categories.map((category) => result.categories[category].percent),
        vat: result.vat,
        vatRate: result.vatRate,
        guarantee: result.guarantee,
      };
    });
    const totals = {
      customsValue: rows.reduce((sum, row) => sum + row.customsValue, 0),
      amounts: categories.map((_, index) => rows.reduce((sum, row) => sum + row.amounts[index], 0)),
      vat: rows.reduce((sum, row) => sum + row.vat, 0),
      guarantee: rows.reduce((sum, row) => sum + row.guarantee, 0),
    };
    const compensatie = Calc.toNumber(state.compensatie);
    const exact = totals.guarantee + (Number.isFinite(compensatie) ? compensatie : 0);
    const guarantee = Calc.guaranteeAmounts(exact, rateFor("EUR"));
    return {
      categories,
      rows,
      totals,
      compensatie: Number.isFinite(compensatie) ? compensatie : 0,
      exact,
      rounded: guarantee.ron,
      eur: guarantee.eur,
      eurExact: guarantee.eurExact,
      eurRate: guarantee.eurRate,
    };
  }

  function buildSummaryShell() {
    const card = document.getElementById("summaryCard");
    summaryRefs.value = h("div", { class: "value", title: "Rotunjit la leu: sub 50 de bani în jos, de la 50 de bani în sus" });
    summaryRefs.eur = h("div", { class: "value-eur" });
    summaryRefs.exact = h("div", { class: "exact" });
    summaryRefs.breakdown = h("tbody");
    summaryRefs.perArticle = h("div", { class: "per-article" });
    summaryRefs.compensatie = h("input", { value: state.compensatie, inputmode: "decimal", class: "num", placeholder: "0.00" });
    summaryRefs.compensatie.addEventListener("input", () => {
      state.compensatie = summaryRefs.compensatie.value;
      renderSummary();
      save();
    });
    summaryRefs.copyStatus = h("div", { class: "copy-status" });
    summaryRefs.table = document.getElementById("summaryTable");
    card.replaceChildren(
      h("div", { class: "total-box" }, h("div", { class: "label" }, "GARANȚIE PROPUSĂ"), summaryRefs.value, summaryRefs.eur, summaryRefs.exact),
      h("table", { class: "breakdown" }, summaryRefs.breakdown),
      summaryRefs.perArticle,
      h("label", { class: "compensatie" }, "Compensație curs (RON)", summaryRefs.compensatie),
      h(
        "div",
        { class: "summary-actions" },
        h("button", { type: "button", class: "secondary", onclick: copySummary, title: "Copiază tabelul pe articole – se lipește în Excel cu Ctrl+V" }, "Copiază pt. Excel"),
        h("button", { type: "button", class: "primary", onclick: printReport }, "Print / PDF"),
      ),
      summaryRefs.copyStatus,
    );
  }

  function renderSummary() {
    if (!summaryRefs.breakdown) {
      return;
    }
    const data = summaryData();
    const single = data.rows.length === 1;

    setChildren(summaryRefs.value, wholeNumber(data.rounded), h("span", { class: "currency" }, "RON"));
    if (Number.isFinite(data.eur)) {
      setChildren(summaryRefs.eur, wholeNumber(data.eur), h("span", { class: "currency" }, "EUR"));
      summaryRefs.eur.title = `${wholeNumber(data.rounded)} RON ÷ ${Calc.formatRate(data.eurRate)} = ${money(data.eurExact)} EUR, `
        + "rotunjit în sus la euro întreg, ca să acopere integral suma în lei";
    } else {
      setChildren(summaryRefs.eur, h("span", { class: "missing" }, "EUR: lipsește cursul EUR"));
      summaryRefs.eur.title = "";
    }
    summaryRefs.exact.textContent = `exact ${money(data.exact)} RON`
      + (Number.isFinite(data.eurRate) ? ` · curs EUR ${Calc.formatRate(data.eurRate)}` : "")
      + (data.compensatie ? ` · incl. compensație ${money(data.compensatie)}` : "");

    const vatRates = Array.from(new Set(data.rows.map((row) => row.vatRate)));
    const rows = [
      h("tr", { class: "sub" }, h("td", null, "Valoare în vamă"), h("td", { class: "num" }, money(data.totals.customsValue))),
      ...data.categories.map((category, index) => {
        const percent = single ? data.rows[0].percents[index] : null;
        return h(
          "tr",
          null,
          h("td", null, Calc.CATEGORY_LABELS[category], percent != null ? h("span", { class: "pct" }, `${num(percent)} %`) : null),
          h("td", { class: "num" }, money(data.totals.amounts[index])),
        );
      }),
      h(
        "tr",
        null,
        h("td", null, "TVA", vatRates.length === 1 ? h("span", { class: "pct" }, `${num(vatRates[0])} %`) : null),
        h("td", { class: "num" }, money(data.totals.vat)),
      ),
      h("tr", { class: "total" }, h("td", null, "Total taxe + TVA (exact)"), h("td", { class: "num" }, money(data.totals.guarantee))),
    ];
    summaryRefs.breakdown.replaceChildren(...rows);

    if (data.rows.length > 1) {
      setChildren(
        summaryRefs.perArticle,
        h("div", { class: "title" }, "Pe articole"),
        ...data.rows.map((row) => h(
          "button",
          {
            type: "button",
            title: "Mergi la articol",
            onclick: () => {
              const view = views.get(row.id);
              if (view) {
                view.root.scrollIntoView({ behavior: "smooth", block: "start" });
              }
            },
          },
          h("span", null, `${row.number}. ${row.code || "–"} ${row.country || ""}`),
          h("span", { class: "value" }, `${wholeNumber(Calc.roundGuarantee(row.guarantee))} RON`),
        )),
      );
    } else {
      summaryRefs.perArticle.replaceChildren();
    }

    renderSummaryTable(data);
  }

  function renderSummaryTable(data) {
    const headers = ["Nr.", "Cod tarifar", "Origine", "Valoare factură", "Curs", "Valoare în vamă"]
      .concat(data.categories.map((category) => Calc.CATEGORY_LABELS[category]), ["TVA", "Garanția"]);
    const body = data.rows.map((row) => h(
      "tr",
      null,
      h("td", { class: "text" }, String(row.number)),
      h("td", { class: "text" }, row.code || "–"),
      h("td", { class: "text" }, row.country || "–"),
      h("td", null, `${money(row.invoice)} ${row.currency}`),
      h("td", null, row.rate ? Calc.formatRate(row.rate) : "–"),
      h("td", null, money(row.customsValue)),
      ...row.amounts.map((amount) => h("td", null, money(amount))),
      h("td", null, money(row.vat)),
      h("td", { class: "guarantee" }, money(row.guarantee)),
    ));
    const total = h(
      "tr",
      { class: "total" },
      h("td", { class: "text", colspan: "5" }, "Total"),
      h("td", null, money(data.totals.customsValue)),
      ...data.totals.amounts.map((amount) => h("td", null, money(amount))),
      h("td", null, money(data.totals.vat)),
      h("td", { class: "guarantee" }, money(data.totals.guarantee)),
    );
    summaryRefs.table.replaceChildren(h(
      "table",
      { class: "summary-table" },
      h("thead", null, h("tr", null, ...headers.map((title) => h("th", null, title)))),
      h("tbody", null, ...body, total),
    ));
  }

  function plain(value) {
    return Number.isFinite(value) ? Calc.roundMoney(value).toFixed(2) : "";
  }

  function summaryTsv() {
    const data = summaryData();
    const lines = [];
    lines.push(["Nr.", "Cod tarifar", "Origine", "Valoare factura", "Moneda", "Curs", "Valoare in vama RON"]
      .concat(data.categories.map((category) => Calc.CATEGORY_LABELS[category]), ["TVA", "Garantia"]));
    data.rows.forEach((row) => {
      lines.push([row.number, row.code, row.country, plain(row.invoice), row.currency, row.rate ? Calc.formatRate(row.rate) : "", plain(row.customsValue)]
        .concat(row.amounts.map(plain), [plain(row.vat), plain(row.guarantee)]));
    });
    lines.push(["Total", "", "", "", "", "", plain(data.totals.customsValue)]
      .concat(data.totals.amounts.map(plain), [plain(data.totals.vat), plain(data.totals.guarantee)]));
    if (data.compensatie) {
      lines.push(["Compensatie curs", "", "", "", "", "", ""].concat(data.categories.map(() => ""), ["", plain(data.compensatie)]));
    }
    lines.push(["Total garantie propusa RON", "", "", "", "", "", ""].concat(data.categories.map(() => ""), ["", String(data.rounded)]));
    if (Number.isFinite(data.eur)) {
      lines.push(["Total garantie propusa EUR", "", "", "", "", "Curs EUR", Calc.formatRate(data.eurRate)].concat(data.categories.map(() => ""), ["", String(data.eur)]));
    }
    return lines.map((line) => line.join("\t")).join("\r\n");
  }

  async function copySummary() {
    const text = summaryTsv();
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      const area = h("textarea", { style: "position:fixed;left:-9999px" });
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    summaryRefs.copyStatus.textContent = "Copiat – lipiți în Excel cu Ctrl+V.";
    setTimeout(() => {
      summaryRefs.copyStatus.textContent = "";
    }, 4000);
  }

  // ------------------------------------------------------------------ raport pentru print

  function renderReport() {
    const report = document.getElementById("report");
    const data = summaryData();
    const usedCurrencies = new Set(["EUR"]);
    state.articles.forEach((article) => {
      if (article.currency && article.currency !== "RON") {
        usedCurrencies.add(article.currency);
      }
    });
    const parts = [
      h("h1", null, "Calcul taxe import / garanție"),
      h(
        "div",
        { class: "meta" },
        `Data de referință TARIC: ${formatDateRo(state.refDate)} · `,
        state.rates ? `Curs vamal valabil ${formatDateRo(state.rates.period.from)} – ${formatDateRo(state.rates.period.to)} · ` : "Curs introdus manual · ",
        `Cursuri: ${Array.from(usedCurrencies).map((code) => `${code} ${Calc.formatRate(rateFor(code))}`).join(", ")} · `,
        `Generat: ${new Date().toLocaleString("ro-RO")}`,
      ),
    ];

    state.articles.forEach((article, index) => {
      const result = article.result;
      if (!result) {
        return;
      }
      parts.push(h("h2", null, `Articolul ${index + 1}: ${digitsOnly(article.code) || "–"} · origine ${countryDisplay(resolveCountry(article.country) || article.country) || "–"}`));
      if (article.taric) {
        parts.push(h("div", { class: "meta" }, article.taric.description));
      }
      const rows = [[
        "Valoare în vamă",
        `${money(result.invoiceValue)} ${result.currency} × ${Calc.formatRate(result.invoiceRate)}${result.borderCostsRon ? ` + costuri ${money(result.borderCostsRon)} RON` : ""}`,
        money(result.customsValue),
      ]];
      result.lines.forEach((entry) => {
        rows.push([
          `${Calc.CATEGORY_LABELS[entry.category]}: ${entry.label}`,
          `${entry.expression || "–"}${entry.steps.length ? `  (${entry.steps.join(" + ")})` : ""}`,
          money(entry.amount),
        ]);
      });
      rows.push([`TVA ${num(result.vatRate)} %`, `bază ${money(result.vatBase)} RON`, money(result.vat)]);
      rows.push(["Garanție articol", "", money(result.guarantee)]);
      parts.push(h(
        "table",
        null,
        h("thead", null, h("tr", null, h("th", null, "Element"), h("th", null, "Calcul"), h("th", null, "Sumă (RON)"))),
        h("tbody", null, ...rows.map((row, rowIndex) => h(
          "tr",
          { class: rowIndex === rows.length - 1 ? "total-line" : null },
          h("td", null, row[0]),
          h("td", null, row[1]),
          h("td", { class: "num" }, row[2]),
        ))),
      ));
    });

    parts.push(h("h2", null, "Rezumat"));
    parts.push(h(
      "table",
      null,
      h("thead", null, h("tr", null, ...["Nr.", "Cod", "Origine", "Valoare factură", "Valoare în vamă"]
        .concat(data.categories.map((category) => Calc.CATEGORY_LABELS[category]), ["TVA", "Garanția"])
        .map((title) => h("th", null, title)))),
      h(
        "tbody",
        null,
        ...data.rows.map((row) => h(
          "tr",
          null,
          h("td", null, String(row.number)),
          h("td", null, row.code),
          h("td", null, row.country),
          h("td", { class: "num" }, `${money(row.invoice)} ${row.currency}`),
          h("td", { class: "num" }, money(row.customsValue)),
          ...row.amounts.map((amount) => h("td", { class: "num" }, money(amount))),
          h("td", { class: "num" }, money(row.vat)),
          h("td", { class: "num" }, money(row.guarantee)),
        )),
        h(
          "tr",
          { class: "total-line" },
          h("td", { colspan: "4" }, "Total"),
          h("td", { class: "num" }, money(data.totals.customsValue)),
          ...data.totals.amounts.map((amount) => h("td", { class: "num" }, money(amount))),
          h("td", { class: "num" }, money(data.totals.vat)),
          h("td", { class: "num" }, money(data.totals.guarantee)),
        ),
      ),
    ));
    if (data.compensatie) {
      parts.push(h("div", { class: "meta" }, `Compensație curs: ${money(data.compensatie)} RON`));
    }
    parts.push(h(
      "div",
      { class: "grand" },
      `Total garanție propusă: ${wholeNumber(data.rounded)} RON`,
      Number.isFinite(data.eur) ? ` · ${wholeNumber(data.eur)} EUR (curs EUR ${Calc.formatRate(data.eurRate)})` : "",
    ));
    report.replaceChildren(...parts);
  }

  function printReport() {
    renderReport();
    window.print();
  }

  // ------------------------------------------------------------------ salvare si pornire

  function save() {
    try {
      const payload = {
        version: 1,
        defaultVat: state.defaultVat,
        compensatie: state.compensatie,
        rateOverrides: state.rateOverrides,
        importedRates: state.importedRates,
        articles: state.articles.map((article) => {
          const data = {};
          PERSISTED_FIELDS.forEach((name) => {
            data[name] = article[name];
          });
          return data;
        }),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      // localStorage indisponibil: aplicatia functioneaza si fara salvare
    }
  }

  function loadSaved() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch (error) {
      return null;
    }
  }

  function articlesFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("cod")) {
      return null;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(params.get("data") || "")) {
      state.refDate = params.get("data");
    }
    return [{
      code: params.get("cod") || "",
      country: (params.get("tara") || "").toUpperCase(),
      value: params.get("valoare") || "",
      currency: (params.get("moneda") || "USD").toUpperCase(),
      quantities: { kg: params.get("kg") || "", buc: params.get("buc") || "" },
    }];
  }

  function newCalculation() {
    if (!window.confirm("Ștergeți toate articolele și începeți un calcul nou?")) {
      return;
    }
    state.articles.forEach((article) => {
      views.get(article.id).root.remove();
      views.delete(article.id);
    });
    state.articles = [];
    state.compensatie = "";
    summaryRefs.compensatie.value = "";
    addArticle({}, { focus: true });
    save();
  }

  async function init() {
    const saved = loadSaved();
    if (saved) {
      const vat = Calc.toNumber(saved.defaultVat);
      state.defaultVat = Number.isFinite(vat) ? vat : 21;
      state.compensatie = saved.compensatie || "";
      state.rateOverrides = saved.rateOverrides && typeof saved.rateOverrides === "object" ? saved.rateOverrides : {};
      state.importedRates = saved.importedRates && typeof saved.importedRates === "object" ? saved.importedRates : {};
    }
    const fromUrl = articlesFromUrl();

    const dateInput = document.getElementById("refDate");
    dateInput.value = state.refDate;
    dateInput.addEventListener("change", () => {
      if (!dateInput.value) {
        dateInput.value = state.refDate;
        return;
      }
      const monthChanged = dateInput.value.slice(0, 7) !== state.refDate.slice(0, 7);
      state.refDate = dateInput.value;
      if (monthChanged) {
        loadRates();
      }
      renderRates();
      state.articles.forEach((article) => lookupArticle(article));
    });

    const vatSelect = document.getElementById("defaultVat");
    vatSelect.value = String(state.defaultVat);
    vatSelect.addEventListener("change", () => {
      state.defaultVat = Calc.toNumber(vatSelect.value);
      state.articles.forEach((article) => {
        if (article.selection) {
          article.selection.vatRate = state.defaultVat;
        }
      });
      recalcAll();
      save();
    });

    document.getElementById("ratesBadge").addEventListener("click", openRatesPanel);
    document.getElementById("btnNew").addEventListener("click", newCalculation);
    document.getElementById("btnAddArticle").addEventListener("click", () => {
      const last = state.articles[state.articles.length - 1];
      addArticle({ country: last ? last.country : "", currency: last ? last.currency : "USD" }, { focus: true });
    });
    document.getElementById("btnRatesRefresh").addEventListener("click", () => loadRates(true));
    window.addEventListener("beforeprint", renderReport);

    buildSummaryShell();
    const articleData = fromUrl || (saved && Array.isArray(saved.articles) && saved.articles.length ? saved.articles : [{}]);
    articleData.forEach((data) => addArticle(data));
    renderRates();
    await Promise.all([loadCountries(), loadRates()]);
    state.articles.forEach((article) => lookupArticle(article));
  }

  document.addEventListener("DOMContentLoaded", init);
})();
