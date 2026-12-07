/*
 * Motorul de calcul pentru taxele la import.
 * Este folosit atat de interfata web (window.Calc), cat si de testele din Node (require).
 *
 * Formula (identica cu foile Excel "Antidumping %", "Antidumping BUC", "Antidumping Acciza"):
 *   Valoare in vama (RON) = valoare factura x curs (+ costuri pana la frontiera UE)
 *   Taxe = taxa vamala + taxe aditionale + anti-dumping/compensatorii + accize + alte taxe
 *   TVA  = (valoare in vama + taxe + costuri dupa frontiera) x cota TVA
 *   Garantie = taxe + TVA
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.Calc = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CATEGORY_ORDER = ["duty", "additional", "antidumping", "excise", "other"];
  const CATEGORY_LABELS = {
    duty: "Taxa vamală",
    additional: "Taxe adiționale",
    antidumping: "Anti-dumping",
    excise: "Accize",
    other: "Alte taxe",
  };
  const QUANTITY_LABELS = {
    kg: "Masă netă (kg)",
    buc: "Număr bucăți (p/st)",
    litri: "Volum (litri)",
    articole: "Număr articole",
  };
  const NONE = "__none__";

  // ------------------------------------------------------------------ text & numere

  function normalizeText(value) {
    return String(value == null ? "" : value)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Accepta 28626.23, 28,626.23, 28.626,23 si 28626,23. */
  function toNumber(value) {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : NaN;
    }
    let text = String(value == null ? "" : value).replace(/[\s\u00a0']/g, "");
    if (!text) {
      return NaN;
    }
    const commas = (text.match(/,/g) || []).length;
    const dots = (text.match(/\./g) || []).length;
    if (commas && dots) {
      text = text.lastIndexOf(",") > text.lastIndexOf(".")
        ? text.replace(/\./g, "").replace(",", ".")
        : text.replace(/,/g, "");
    } else if (commas > 1) {
      text = text.replace(/,/g, "");
    } else if (commas === 1) {
      text = text.replace(",", ".");
    } else if (dots > 1) {
      text = text.replace(/\./g, "");
    }
    const number = Number(text);
    return Number.isFinite(number) ? number : NaN;
  }

  const moneyFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });

  /**
   * Rotunjire la bani ca in Excel: 748622.895 (stocat binar ca 748622.89499999...) -> 748622.90.
   * Corectia relativa de 1e-12 elimina doar eroarea de reprezentare binara.
   */
  function roundMoney(value) {
    if (!Number.isFinite(value)) {
      return NaN;
    }
    const scaled = value * 100;
    return Math.round(scaled + Math.abs(scaled) * 1e-12) / 100;
  }

  function formatMoney(value) {
    return Number.isFinite(value) ? moneyFormat.format(roundMoney(value)) : "–";
  }

  function formatNumber(value) {
    return Number.isFinite(value) ? numberFormat.format(value) : "–";
  }

  function formatRate(value) {
    if (!Number.isFinite(value)) {
      return "–";
    }
    const digits = value < 0.1 ? 6 : 4;
    return value.toFixed(digits);
  }

  // ------------------------------------------------------------------ clasificare masuri TARIC

  function classifyMeasure(measure) {
    if (measure.kind === "restriction") {
      return "restriction";
    }
    const name = normalizeText(measure.name);
    if (name.includes("statistic") || name.includes("supraveghere") || name.includes("reexaminare")) return "info";
    if (name.includes("valoare adaugata")) return "vat";
    if (name.includes("acciz")) return "excise";
    if (name.includes("anti-dumping") || name.includes("antidumping") || name.includes("compensati")) return "antidumping";
    if (name.includes("procesare") || name.includes("trimiteri cu valoare mica")) return "ecommerce";
    if (name.includes("tara terta")) return "duty";
    if (name.startsWith("suspendare") || name.includes("contingent") || name.includes("preferint")) return "dutyAlternative";
    if (name.includes("aditional") || name.includes("salvgard")) return "additional";
    return "other";
  }

  // ------------------------------------------------------------------ expresii de taxare

  const NUMBER = "-?\\d+(?:[.,]\\d+)?";
  const PERCENT_RE = new RegExp(`^(${NUMBER})\\s*%$`);
  const BARE_NUMBER_RE = new RegExp(`^(${NUMBER})$`);
  const SPECIFIC_RE = new RegExp(`^(${NUMBER})\\s*([A-Za-z]{3})\\s*/\\s*(.+)$`);
  const FIXED_RE = new RegExp(`^(${NUMBER})\\s*([A-Za-z]{3})$`);

  function parseTerm(text) {
    const term = String(text).trim();
    if (!term) {
      return null;
    }
    let match = term.match(PERCENT_RE) || term.match(BARE_NUMBER_RE);
    if (match) {
      return { type: "percent", value: toNumber(match[1]) };
    }
    match = term.match(SPECIFIC_RE);
    if (match) {
      return { type: "specific", value: toNumber(match[1]), currency: match[2].toUpperCase(), unit: match[3].trim() };
    }
    match = term.match(FIXED_RE);
    if (match) {
      return { type: "fixed", value: toNumber(match[1]), currency: match[2].toUpperCase() };
    }
    return { type: "unsupported", raw: term };
  }

  function splitTerms(text) {
    return String(text).split(/\s*\+\s*/).map(parseTerm).filter(Boolean);
  }

  function parseExpression(expression) {
    const raw = String(expression == null ? "" : expression).replace(/\s+/g, " ").trim();
    const parsed = { raw, empty: !raw, terms: [], min: null, max: null, supported: false, pureAdValorem: false, percent: null };
    if (!raw) {
      return parsed;
    }
    const pieces = raw.split(/\s+(MIN|MAX)\s+/i);
    parsed.terms = splitTerms(pieces[0]);
    for (let index = 1; index < pieces.length; index += 2) {
      const clause = splitTerms(pieces[index + 1] || "");
      if (pieces[index].toUpperCase() === "MIN") {
        parsed.min = clause;
      } else {
        parsed.max = clause;
      }
    }
    const allTerms = parsed.terms.concat(parsed.min || [], parsed.max || []);
    parsed.supported = allTerms.length > 0 && allTerms.every((term) => term.type !== "unsupported");
    parsed.pureAdValorem = parsed.supported && !parsed.min && !parsed.max
      && parsed.terms.every((term) => term.type === "percent");
    parsed.percent = parsed.pureAdValorem ? parsed.terms.reduce((sum, term) => sum + term.value, 0) : null;
    return parsed;
  }

  const UNIT_RULES = [
    { pattern: /^100 ?kg$/, key: "kg", divisor: 100 },
    { pattern: /^(1000 ?kg|t|tona|tone|tonne)$/, key: "kg", divisor: 1000 },
    { pattern: /^kg$/, key: "kg", divisor: 1 },
    { pattern: /^1000 ?p\/st$/, key: "buc", divisor: 1000 },
    { pattern: /^(p\/st|buc|bucata|bucati)$/, key: "buc", divisor: 1 },
    { pattern: /^articol(e)?$/, key: "articole", divisor: 1 },
    { pattern: /^hl$/, key: "litri", divisor: 100 },
    { pattern: /^(l|litru|litri)$/, key: "litri", divisor: 1 },
    { pattern: /^1000 ?l$/, key: "litri", divisor: 1000 },
  ];

  /** Leaga unitatea TARIC (100 kg, p/st, hl...) de cantitatea pe care o introduce utilizatorul. */
  function unitInfo(unitText) {
    const raw = String(unitText || "").trim();
    const normalized = normalizeText(raw).replace(/\s*\/\s*/g, "/");
    for (const rule of UNIT_RULES) {
      if (rule.pattern.test(normalized)) {
        return { key: rule.key, divisor: rule.divisor, label: QUANTITY_LABELS[rule.key], unit: raw };
      }
    }
    return { key: `u:${raw}`, divisor: 1, label: `Cantitate (${raw})`, unit: raw };
  }

  function currencyRate(currency, fx) {
    const code = String(currency || "").toUpperCase();
    if (!code || code === "RON") {
      return 1;
    }
    const rate = fx ? fx(code) : null;
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  }

  function evaluateTerms(terms, context, report, recordSteps) {
    let amount = 0;
    terms.forEach((term) => {
      if (term.type === "percent") {
        amount += (context.customsValue * term.value) / 100;
        if (recordSteps) {
          report.steps.push(`${formatNumber(term.value)} % × ${formatMoney(context.customsValue)} RON`);
        }
      } else if (term.type === "specific") {
        const unit = unitInfo(term.unit);
        report.units.push(unit);
        const quantity = toNumber(context.quantities[unit.key]);
        const rate = currencyRate(term.currency, context.fx);
        if (!Number.isFinite(quantity)) {
          report.missingQuantities.push(unit);
          return;
        }
        if (!rate) {
          report.missingRates.push(term.currency);
          return;
        }
        const units = quantity / unit.divisor;
        amount += term.value * units * rate;
        if (recordSteps) {
          const conversion = term.currency === "RON" ? "" : ` × ${formatRate(rate)}`;
          report.steps.push(`${formatNumber(term.value)} ${term.currency}/${term.unit} × ${formatNumber(units)}${conversion}`);
        }
      } else if (term.type === "fixed") {
        const rate = currencyRate(term.currency, context.fx);
        if (!rate) {
          report.missingRates.push(term.currency);
          return;
        }
        amount += term.value * rate;
        if (recordSteps) {
          report.steps.push(`${formatNumber(term.value)} ${term.currency}${term.currency === "RON" ? "" : ` × ${formatRate(rate)}`}`);
        }
      }
    });
    return amount;
  }

  function evaluateExpression(parsed, context) {
    const report = { amount: 0, steps: [], units: [], missingQuantities: [], missingRates: [] };
    if (parsed.empty || !parsed.supported) {
      return report;
    }
    let amount = evaluateTerms(parsed.terms, context, report, true);
    if (parsed.min) {
      const minimum = evaluateTerms(parsed.min, context, report, false);
      if (amount < minimum) {
        amount = minimum;
        report.steps.push(`se aplică minimul: ${formatMoney(minimum)} RON`);
      }
    }
    if (parsed.max) {
      const maximum = evaluateTerms(parsed.max, context, report, false);
      if (amount > maximum) {
        amount = maximum;
        report.steps.push(`se aplică maximul: ${formatMoney(maximum)} RON`);
      }
    }
    report.amount = amount;
    return report;
  }

  // ------------------------------------------------------------------ modelul articolului (masuri grupate)

  function emptyModel() {
    return {
      dutyOptions: [],
      additional: [],
      antidumping: [],
      excise: [],
      vat: [],
      ecommerce: [],
      other: [],
      restrictions: [],
      notApplicable: [],
      adCodes: [],
      exciseCodes: [],
    };
  }

  function distinctCodes(measures) {
    const codes = [];
    measures.forEach((measure) => {
      const code = measure.additionalCode || "";
      if (!codes.includes(code)) {
        codes.push(code);
      }
    });
    return codes;
  }

  function buildModel(taric) {
    const model = emptyModel();
    ((taric && taric.measures) || []).forEach((source) => {
      const measure = Object.assign({}, source);
      measure.category = classifyMeasure(measure);
      measure.parsed = parseExpression(measure.expression);
      if (measure.applicable === false) {
        model.notApplicable.push(measure);
        return;
      }
      switch (measure.category) {
        case "restriction":
        case "info":
          model.restrictions.push(measure);
          break;
        case "duty":
          measure.isMain = true;
          model.dutyOptions.push(measure);
          break;
        case "dutyAlternative":
          measure.isMain = false;
          model.dutyOptions.push(measure);
          break;
        case "additional":
          model.additional.push(measure);
          break;
        case "antidumping":
          model.antidumping.push(measure);
          break;
        case "excise":
          model.excise.push(measure);
          break;
        case "vat":
          model.vat.push(measure);
          break;
        case "ecommerce":
          model.ecommerce.push(measure);
          break;
        default:
          model.other.push(measure);
      }
    });
    model.adCodes = distinctCodes(model.antidumping);
    model.exciseCodes = distinctCodes(model.excise);
    return model;
  }

  /** Codul "toate celelalte companii" (de regula xx999), altfel codul cu taxa cea mai mare. */
  function residualCode(codes, measures) {
    const realCodes = codes.filter(Boolean);
    if (!realCodes.length) {
      return "";
    }
    const residual = realCodes.find((code) => /999$/.test(code));
    if (residual) {
      return residual;
    }
    let best = realCodes[0];
    let bestValue = -1;
    realCodes.forEach((code) => {
      const value = measures
        .filter((measure) => measure.additionalCode === code)
        .reduce((sum, measure) => sum + (measure.parsed.percent || 0), 0);
      if (value > bestValue) {
        best = code;
        bestValue = value;
      }
    });
    return best;
  }

  function measuresForCode(measures, code) {
    if (code === NONE) {
      return [];
    }
    return measures.filter((measure) => !measure.additionalCode || measure.additionalCode === code);
  }

  function antidumpingMeasuresFor(model, code) {
    return measuresForCode(model.antidumping, code);
  }

  function exciseMeasuresFor(model, code) {
    return measuresForCode(model.excise, code);
  }

  function defaultInclude(measure) {
    if (measure.category === "ecommerce") {
      return false;
    }
    return true;
  }

  function isIncluded(measure, selection) {
    const value = selection.include ? selection.include[measure.key] : undefined;
    return value === undefined ? defaultInclude(measure) : Boolean(value);
  }

  function defaultSelection(model, settings) {
    const mainDuty = model.dutyOptions.find((measure) => measure.isMain && !measure.additionalCode && !measure.hasConditions)
      || model.dutyOptions.find((measure) => measure.isMain)
      || null;
    const defaultVat = settings && Number.isFinite(toNumber(settings.defaultVat)) ? toNumber(settings.defaultVat) : 21;
    return {
      dutyKey: mainDuty ? mainDuty.key : null,
      adCode: residualCode(model.adCodes, model.antidumping),
      adCertificate: true,
      exciseCode: model.exciseCodes.find(Boolean) || "",
      vatRate: defaultVat,
      include: {},
      conditionChoice: {},
      overrides: {},
    };
  }

  /** Pastreaza alegerile salvate doar daca masurile respective exista in continuare. */
  function mergeSelection(model, saved, settings) {
    const selection = defaultSelection(model, settings);
    if (!saved) {
      return selection;
    }
    const allMeasures = [].concat(model.dutyOptions, model.additional, model.antidumping, model.excise, model.vat, model.ecommerce, model.other);
    const keys = new Set(allMeasures.map((measure) => measure.key));
    if (saved.dutyKey && model.dutyOptions.some((measure) => measure.key === saved.dutyKey)) {
      selection.dutyKey = saved.dutyKey;
    }
    if (saved.adCode === NONE || model.adCodes.includes(saved.adCode)) {
      selection.adCode = saved.adCode;
    }
    if (typeof saved.adCertificate === "boolean") {
      selection.adCertificate = saved.adCertificate;
    }
    if (saved.exciseCode === NONE || model.exciseCodes.includes(saved.exciseCode)) {
      selection.exciseCode = saved.exciseCode;
    }
    if (Number.isFinite(toNumber(saved.vatRate))) {
      selection.vatRate = toNumber(saved.vatRate);
    }
    ["include", "conditionChoice", "overrides"].forEach((field) => {
      Object.entries(saved[field] || {}).forEach(([key, value]) => {
        if (keys.has(key)) {
          selection[field][key] = value;
        }
      });
    });
    return selection;
  }

  function vatOptions(model) {
    const byRate = new Map();
    model.vat.forEach((measure) => {
      const parsed = measure.parsed || parseExpression(measure.expression);
      if (!parsed.pureAdValorem) {
        return;
      }
      const entry = byRate.get(parsed.percent) || { rate: parsed.percent, codes: [], fromTaric: true };
      if (measure.additionalCode) {
        entry.codes.push(measure.additionalCode);
      }
      byRate.set(parsed.percent, entry);
    });
    [21, 11, 0].forEach((rate) => {
      if (!byRate.has(rate)) {
        byRate.set(rate, { rate, codes: [], fromTaric: false });
      }
    });
    return Array.from(byRate.values())
      .sort((first, second) => second.rate - first.rate)
      .map((entry) => {
        const codes = entry.codes.length ? ` (${entry.codes.join(", ")})` : "";
        return Object.assign(entry, { label: `${formatNumber(entry.rate)} %${entry.fromTaric ? ` – TARIC${codes}` : ""}` });
      });
  }

  function defaultConditionIndex(measure, options, selection) {
    if (measure.category === "antidumping" && selection.adCertificate !== false) {
      const withCertificate = options.findIndex((option) => option.certificate && !option.notFulfilled && !option.notApplied && option.amount);
      if (withCertificate >= 0) {
        return withCertificate;
      }
    }
    const fallback = options.findIndex((option) => option.notFulfilled);
    return fallback >= 0 ? fallback : options.length - 1;
  }

  function measureLabel(measure) {
    let label = measure.name;
    if (measure.additionalCode) {
      label += ` (${measure.additionalCode})`;
    }
    if (measure.orderNumber) {
      label += ` – nr. ordine ${measure.orderNumber}`;
    }
    return label;
  }

  function resolveExpression(measure, selection, conditions) {
    const override = selection.overrides ? selection.overrides[measure.key] : undefined;
    if (override != null && String(override).trim() !== "") {
      return { expression: String(override), source: "manual" };
    }
    if (measure.hasConditions && !measure.expression) {
      const options = measure.measureId ? conditions[measure.measureId] : null;
      if (!options) {
        return { expression: "", source: "pending" };
      }
      if (!options.length) {
        return { expression: "", source: "empty" };
      }
      const chosen = selection.conditionChoice ? selection.conditionChoice[measure.key] : undefined;
      const index = chosen != null && options[chosen] ? Number(chosen) : defaultConditionIndex(measure, options, selection);
      const option = options[index];
      return { expression: option.notApplied ? "" : option.amount, source: "condition", option, optionIndex: index, options };
    }
    return { expression: measure.expression || "", source: measure.expression ? "taric" : "empty" };
  }

  // ------------------------------------------------------------------ calculul pe articol

  function computeArticle(params) {
    const input = params.input || {};
    const model = params.model || emptyModel();
    const selection = params.selection || defaultSelection(model, params.settings);
    const conditions = params.conditions || {};
    const fx = params.fx || (() => null);
    const warnings = [];
    const lines = [];
    const neededUnits = new Map();

    const currency = String(input.currency || "RON").toUpperCase();
    const invoiceValue = toNumber(input.value);
    const invoiceRate = currencyRate(currency, fx);
    if (!Number.isFinite(invoiceValue)) {
      warnings.push("Introduceți valoarea facturii.");
    }
    if (!invoiceRate) {
      warnings.push(`Lipsește cursul valutar pentru ${currency}.`);
    }
    const invoiceValueRon = (Number.isFinite(invoiceValue) ? invoiceValue : 0) * (invoiceRate || 0);

    let borderCostsRon = 0;
    const borderCosts = toNumber(input.costsBorder);
    if (Number.isFinite(borderCosts) && borderCosts !== 0) {
      const rate = currencyRate(input.costsBorderCurrency || "EUR", fx);
      if (rate) {
        borderCostsRon = borderCosts * rate;
      } else {
        warnings.push(`Lipsește cursul pentru ${input.costsBorderCurrency}.`);
      }
    }
    const afterCosts = toNumber(input.costsAfter);
    const afterCostsRon = Number.isFinite(afterCosts) ? afterCosts : 0;
    const customsValue = invoiceValueRon + borderCostsRon;
    const context = { customsValue, quantities: input.quantities || {}, fx };

    function noteEvaluation(label, evaluation) {
      evaluation.units.forEach((unit) => neededUnits.set(unit.key, unit));
      evaluation.missingQuantities.forEach((unit) => warnings.push(`${label}: completați „${unit.label}”.`));
      evaluation.missingRates.forEach((code) => warnings.push(`${label}: lipsește cursul pentru ${code}.`));
    }

    function addMeasureLine(category, measure) {
      const resolved = resolveExpression(measure, selection, conditions);
      const parsed = parseExpression(resolved.expression);
      const evaluation = evaluateExpression(parsed, context);
      const label = measureLabel(measure);
      if (resolved.source === "pending") {
        warnings.push(`${label}: se încarcă condițiile din TARIC…`);
      } else if (!parsed.empty && !parsed.supported) {
        warnings.push(`${label}: expresia „${resolved.expression}” nu poate fi calculată automat – modificați rata manual (✎).`);
      } else if (parsed.empty && resolved.source === "empty") {
        warnings.push(`${label}: TARIC nu indică o valoare – verificați condițiile măsurii.`);
      }
      noteEvaluation(label, evaluation);
      lines.push({
        category,
        key: measure.key,
        label,
        measure,
        expression: resolved.expression,
        source: resolved.source,
        option: resolved.option || null,
        parsed,
        amount: evaluation.amount,
        steps: evaluation.steps,
      });
    }

    const duty = model.dutyOptions.find((measure) => measure.key === selection.dutyKey);
    if (duty) {
      addMeasureLine("duty", duty);
    }
    model.additional.forEach((measure) => {
      if (isIncluded(measure, selection)) {
        addMeasureLine("additional", measure);
      }
    });
    antidumpingMeasuresFor(model, selection.adCode).forEach((measure) => addMeasureLine("antidumping", measure));
    exciseMeasuresFor(model, selection.exciseCode).forEach((measure) => addMeasureLine("excise", measure));
    model.other.concat(model.ecommerce).forEach((measure) => {
      if (isIncluded(measure, selection)) {
        addMeasureLine("other", measure);
      }
    });

    (input.manualLines || []).forEach((manualLine, index) => {
      const parsed = parseExpression(manualLine.expression);
      const evaluation = evaluateExpression(parsed, context);
      const label = manualLine.label || `Taxă introdusă manual ${index + 1}`;
      if (!parsed.empty && !parsed.supported) {
        warnings.push(`${label}: expresia „${manualLine.expression}” nu este recunoscută (ex.: 3.7 %, 57.28 EUR/p/st, 4674 RON/100 kg, 1500 RON).`);
      }
      noteEvaluation(label, evaluation);
      lines.push({
        category: CATEGORY_ORDER.includes(manualLine.category) ? manualLine.category : "other",
        key: `manual-${index}`,
        label,
        manual: true,
        expression: manualLine.expression,
        source: "manual",
        parsed,
        amount: evaluation.amount,
        steps: evaluation.steps,
      });
    });

    const categories = {};
    let dutiesTotal = 0;
    CATEGORY_ORDER.forEach((category) => {
      const categoryLines = lines.filter((line) => line.category === category);
      const amount = categoryLines.reduce((sum, line) => sum + line.amount, 0);
      const adValorem = categoryLines.length > 0 && categoryLines.every((line) => line.parsed.pureAdValorem);
      categories[category] = {
        amount,
        lines: categoryLines,
        percent: adValorem ? categoryLines.reduce((sum, line) => sum + line.parsed.percent, 0) : null,
      };
      dutiesTotal += amount;
    });

    let vatRate = toNumber(selection.vatRate);
    if (!Number.isFinite(vatRate)) {
      vatRate = 0;
      warnings.push("Alegeți cota de TVA.");
    }
    const vatBase = customsValue + dutiesTotal + afterCostsRon;
    const vat = (vatBase * vatRate) / 100;

    return {
      currency,
      invoiceValue,
      invoiceRate,
      invoiceValueRon,
      borderCostsRon,
      afterCostsRon,
      customsValue,
      categories,
      dutiesTotal,
      vatRate,
      vatBase,
      vat,
      guarantee: dutiesTotal + vat,
      lines,
      warnings: Array.from(new Set(warnings)),
      neededUnits: Array.from(neededUnits.values()),
    };
  }

  /** Rotunjire la leu: sub 50 de bani in jos, de la 50 de bani in sus (226,685.62 -> 226,686). */
  function roundGuarantee(value) {
    return Number.isFinite(value) ? withoutNegativeZero(Math.round(roundMoney(value))) : NaN;
  }

  /** -0 (ex. Math.ceil(-1e-9)) s-ar afisa "-0"; il transformam in 0. */
  function withoutNegativeZero(value) {
    return value === 0 ? 0 : value;
  }

  /**
   * Cursul vamal din textul copiat de pe pagina customs.ro (Ctrl+A, Ctrl+C), ex.:
   * "Valută  2026-12-01 - 2026-12-31  AED 1,3267  AUD 3,2794 ... HUF100 1,4546 ...".
   * Se citesc doar randurile consecutive de dupa antetul cu perioada; rezultat null daca
   * lipsesc perioada sau EUR/USD.
   */
  function parseCustomsRatesText(text) {
    const source = String(text || "").replace(/\u00a0/g, " ");
    const period = /(\d{4})-(\d{2})-(\d{2})\s*[-–]\s*(\d{4})-(\d{2})-(\d{2})/.exec(source);
    if (!period) {
      return null;
    }
    const row = /\s*([A-Z]{3})(\d{0,4})\s+(\d{1,4}(?:[.,]\d{1,6})?)(?![\d.,])/y;
    row.lastIndex = period.index + period[0].length;
    const rates = [];
    const seen = new Set();
    let match = row.exec(source);
    while (match) {
      const currency = match[1];
      const units = match[2] ? Number(match[2]) : 1;
      const value = toNumber(match[3]);
      if (!seen.has(currency) && units > 0 && Number.isFinite(value) && value > 0) {
        seen.add(currency);
        rates.push({ currency, units, value, perUnit: value / units });
      }
      match = row.exec(source);
    }
    if (!seen.has("EUR") || !seen.has("USD")) {
      return null;
    }
    return {
      month: `${period[1]}-${period[2]}`,
      period: { from: `${period[1]}-${period[2]}-${period[3]}`, to: `${period[4]}-${period[5]}-${period[6]}` },
      rates,
    };
  }

  /**
   * Garantia propusa in lei (rotunjita la leu) si echivalentul in EUR la cursul vamal EUR.
   * EUR se rotunjeste in sus la euro intreg, ca suma in EUR sa acopere integral suma in lei.
   */
  function guaranteeAmounts(exactRon, eurRate) {
    const ron = roundGuarantee(exactRon);
    const rate = Number.isFinite(eurRate) && eurRate > 0 ? eurRate : NaN;
    const eurExact = Number.isFinite(ron) && Number.isFinite(rate) ? ron / rate : NaN;
    const eur = Number.isFinite(eurExact) ? withoutNegativeZero(Math.ceil(roundMoney(eurExact) - 1e-9)) : NaN;
    return { ronExact: exactRon, ron, eurRate: rate, eurExact, eur };
  }

  return {
    NONE,
    CATEGORY_ORDER,
    CATEGORY_LABELS,
    QUANTITY_LABELS,
    normalizeText,
    toNumber,
    roundMoney,
    formatMoney,
    formatNumber,
    formatRate,
    parseCustomsRatesText,
    classifyMeasure,
    parseExpression,
    unitInfo,
    evaluateExpression,
    emptyModel,
    buildModel,
    residualCode,
    antidumpingMeasuresFor,
    exciseMeasuresFor,
    isIncluded,
    defaultSelection,
    mergeSelection,
    vatOptions,
    defaultConditionIndex,
    measureLabel,
    resolveExpression,
    computeArticle,
    roundGuarantee,
    guaranteeAmounts,
  };
});
