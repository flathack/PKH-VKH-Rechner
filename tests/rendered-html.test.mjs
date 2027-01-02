import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test, { after } from "node:test";
import { unstable_dev } from "wrangler";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import legalData from "../app/legal-data.json" with { type: "json" };
import { incomeForRecipient, monthlyIncome } from "../app/income-items.mjs";
import {
  ALLOWANCE_SETS,
  LEGAL_DATA,
  calculateDependentAllowance,
  calculateMonthlyRate,
  calculatePkh,
  calculateSpouseAllowance,
  calculateTravelCosts,
  legalDataForDate,
  nextMonth,
} from "../app/pkh-law.mjs";

const REQUIRED_ALLOWANCE_KEYS = ["employed", "party", "adult", "teen", "child", "youngChild"];
const REMOVED_DISCLAIMER_PATTERN = /legal-disclaimer|screen-disclaimer|print-disclaimer|Rechtlicher Hinweis|privates Hobbyprojekt eines Rechtspflegers|ersetzt keine Rechtsberatung|kein Anspruch auf Richtigkeit, Vollständigkeit oder Aktualität|Die Berechnung und ihr Ergebnis sind unverbindlich/i;
const OFFICIAL_SOURCE_HOSTS = new Set(["www.gesetze-im-internet.de", "www.recht.bund.de", "juris.bundesgerichtshof.de"]);
const execFileAsync = promisify(execFile);
const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PUBLIC_SITE_URL = "https://flathack.github.io/PKH-VKH-Rechner/";
const PUBLIC_SITEMAP_URL = `${PUBLIC_SITE_URL}sitemap.xml`;
const SEO_TITLE = `PKH-/VKH-Rechner ${legalData.calculationYear} – Prozesskostenhilfe nach § 115 ZPO`;
const SEO_DESCRIPTION = `PKH-/VKH-Rechner ${legalData.calculationYear}: Monatsrate nach § 115 ZPO mit Freibeträgen, Unterhalt, Wohn- und Fahrtkosten berechnen. Kostenlos und lokal ohne Upload.`;
const SEO_HEADING = `PKH- und VKH-Rechner ${legalData.calculationYear}`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseIsoDate(value, label) {
  assert.match(value, /^\d{4}-\d{2}-\d{2}$/, `${label}: ungültiges Format`);
  const parsed = new Date(`${value}T00:00:00Z`);
  assert.equal(parsed.toISOString().slice(0, 10), value, `${label}: ungültiges Kalenderdatum`);
  return parsed;
}

function calculationInput(overrides = {}) {
  return {
    location: "bund",
    netIncome: 0,
    otherIncome: 0,
    annualPayments: 0,
    mandatoryDeductions: 0,
    employed: false,
    spouse: false,
    spouseEmployed: false,
    spouseIncome: 0,
    dependents: [],
    warmRent: 0,
    housingMode: "full",
    otherHouseholdIncome: 0,
    householdPeople: 1,
    insuranceAndWork: 0,
    additionalMaintenance: 0,
    additionalNeeds: 0,
    specialBurdens: 0,
    customDeductions: [],
    ...overrides,
  };
}

let workerPromise;
async function render() {
  workerPromise ??= unstable_dev(resolve(PROJECT_ROOT, "dist/server/index.js"), {
    config: resolve(PROJECT_ROOT, "dist/server/wrangler.json"), local: true, port: 0,
    logLevel: "error", experimental: { disableExperimentalWarning: true },
  });
  return (await workerPromise).fetch("/", { headers: { accept: "text/html" } });
}
after(async () => { if (workerPromise) await (await workerPromise).stop(); });

test("validiert das zentrale Rechtsstands-Manifest", () => {
  assert.equal(legalData.schemaVersion, 1);
  assert.equal(legalData.jurisdiction, "DE");
  assert.ok(Number.isInteger(legalData.calculationYear) && legalData.calculationYear > 0);
  const issuedOn = parseIsoDate(legalData.legalBasis.issuedOn, "Ausfertigungsdatum");
  const publishedOn = parseIsoDate(legalData.legalBasis.publishedOn, "Veröffentlichungsdatum");
  const effectiveFrom = parseIsoDate(legalData.effectiveFrom, "Gültigkeitsbeginn");
  assert.ok(issuedOn <= publishedOn, "Ausfertigung muss spätestens bei Veröffentlichung liegen");
  assert.ok(publishedOn <= effectiveFrom, "Veröffentlichung muss spätestens bei Gültigkeitsbeginn liegen");
  assert.equal(Number(legalData.effectiveFrom.slice(0, 4)), legalData.calculationYear);
  assert.equal(legalData.legalBasis.shortName, "PKHB 2027");
  assert.equal(legalData.effectiveFrom, "2027-01-01");
  assert.equal(legalData.legalBasis.issuedOn, "2026-12-18");
  assert.equal(legalData.legalBasis.publishedOn, "2026-12-23");
  assert.equal(legalData.legalBasis.citation, "BGBl. 2026 I Nr. 420");
  assert.equal(legalData.sources.federalGazette.url, "https://www.recht.bund.de/bgbl/1/2026/420/VO.html");

  for (const source of Object.values(legalData.sources)) {
    const url = new URL(source.url);
    assert.equal(url.protocol, "https:");
    assert.ok(OFFICIAL_SOURCE_HOSTS.has(url.hostname), `Nichtamtliche Quelle: ${url.hostname}`);
    assert.ok(source.title.trim().length > 0);
  }

  assert.deepEqual(Object.keys(legalData.allowanceSets), ["bund", "ffb", "muenchen", "landkreisMuenchen"]);
  for (const allowanceSet of Object.values(legalData.allowanceSets)) {
    assert.ok(allowanceSet.label.trim().length > 0);
    for (const key of REQUIRED_ALLOWANCE_KEYS) {
      assert.ok(Number.isInteger(allowanceSet[key]) && allowanceSet[key] > 0, `${allowanceSet.label}: ${key}`);
    }
  }

  assert.deepEqual(legalData.monthlyRate, {
    incomeThreshold: 600,
    thresholdRate: 300,
    incomeDivisor: 2,
    minimumRate: 10,
    maximumInstallments: 48,
  });
  for (const [key, value] of Object.entries(legalData.monthlyRate)) {
    assert.ok(Number.isInteger(value) && value > 0, `Ungültiger Ratenparameter: ${key}`);
  }
});

test("verwendet das Manifest als einzige Quelle für den Rechtsstand", async () => {
  assert.deepEqual(LEGAL_DATA, legalData);
  assert.deepEqual(ALLOWANCE_SETS, legalData.allowanceSets);

  const [lawSource, pageSource, layoutSource, standaloneSource] = await Promise.all([
    readFile(new URL("../app/pkh-law.mjs", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../standalone/index.html", import.meta.url), "utf8"),
  ]);
  const productionFiles = [lawSource, pageSource, layoutSource, standaloneSource];
  const duplicatedLegalState = /PKHB 2026|BGBl\. 2025 I Nr\. 360|60_000|600,00|300,00|48\s+(?:Monats)?raten|\*\s*48|Ratenrechner 2026/i;
  for (const duplicate of ["48 Raten", "48 Monatsraten", "monthlyRate * 48"]) {
    assert.match(duplicate, duplicatedLegalState);
  }
  for (const source of productionFiles) {
    assert.doesNotMatch(source, duplicatedLegalState);
  }
  assert.match(pageSource, /Obergrenze bei \{monthlyRate\.maximumInstallments\} Raten/);
  assert.match(pageSource, /calculation\.maximumContribution/);
});

test("leitet die Ratenparameter aus dem Manifest ab", () => {
  const { incomeThreshold, thresholdRate, minimumRate } = legalData.monthlyRate;
  assert.equal(calculateMonthlyRate(incomeThreshold), thresholdRate);
  assert.equal(calculateMonthlyRate((minimumRate * legalData.monthlyRate.incomeDivisor) - 0.01), 0);
  assert.equal(calculateMonthlyRate(incomeThreshold + 1.75), thresholdRate + 1);
});

test("hinterlegt die Fahrtkostenpauschale samt amtlicher Quellen im jeweiligen Rechtsstand", () => {
  for (const date of ["2025-01-01", "2026-01-01"]) {
    const law = legalDataForDate(date);
    assert.equal(law.travelCosts.carMonthlyRatePerKm, 5.20);
    assert.equal(law.travelCosts.maximumDistanceKm, null);
    assert.equal(law.sources.travelCostsRegulation.url, "https://www.gesetze-im-internet.de/bshg_76dv/__3.html");
    assert.equal(new URL(law.sources.travelCostsBgh.url).hostname, "juris.bundesgerichtshof.de");
  }
});

test("berechnet volle einfache Entfernungskilometer ohne 40-km-Grenze", () => {
  for (const [distanceKm, expected] of [[0, 0], [25, 130], [24.9, 124.8], [40, 208], [50, 260], [110, 572]]) {
    const result = calculateTravelCosts({ method: "car", distanceKm, reason: "Kein ÖPNV bei Schichtbeginn" });
    assert.equal(result.deduction, expected, `${distanceKm} km`);
    assert.equal(result.incomplete, false);
  }
  const customLaw = { ...LEGAL_DATA, travelCosts: { ...LEGAL_DATA.travelCosts, carMonthlyRatePerKm: 6 } };
  assert.equal(calculateTravelCosts({ method: "car", distanceKm: 25, reason: "Geprüft" }, customLaw).deduction, 150);
});

test("unterscheidet Ticketkosten, geprüfte Sonderfälle und fehlende Angaben", () => {
  assert.equal(calculateTravelCosts({ method: "public", monthlyAmount: 61.25 }).deduction, 61.25);
  assert.equal(calculateTravelCosts({ method: "manual", monthlyAmount: 312.40, reason: "Gerichtlich geprüfter Ansatz" }).deduction, 312.40);
  for (const input of [
    { method: "car", distanceKm: null, reason: "Geprüft" },
    { method: "car", distanceKm: 25, reason: " " },
    { method: "car", distanceKm: -1, reason: "Geprüft" },
    { method: "car", distanceKm: Infinity, reason: "Geprüft" },
    { method: "public", monthlyAmount: null },
    { method: "public", monthlyAmount: -1 },
    { method: "public", monthlyAmount: 100, reimbursement: -30 },
    { method: "bike" },
    { method: "manual", monthlyAmount: 100, reason: "" },
  ]) {
    const result = calculateTravelCosts(input);
    assert.equal(result.incomplete, true);
    assert.equal(result.deduction, 0);
  }
  assert.equal(calculateTravelCosts({ method: "none", distanceKm: 25, monthlyAmount: 100, reimbursement: 30 }).deduction, 0);
});

test("verrechnet Erstattungen nur einmal und nie über die Fahrtkosten hinaus", () => {
  const travel = { method: "car", distanceKm: 25, reason: "Geprüft", reimbursement: 30 };
  assert.equal(calculateTravelCosts(travel).deduction, 100);
  assert.equal(calculateTravelCosts({ ...travel, reimbursement: 200 }).deduction, 0);
  assert.equal(calculateTravelCosts({ ...travel, reimbursement: 200 }).reimbursementExcess, 70);
  assert.equal(calculateTravelCosts({ ...travel, reimbursementIncludedInIncome: true }).deduction, 130);
  const base = calculationInput({ netIncome: 2000, employed: true, warmRent: 500, insuranceAndWork: 50, travel });
  const netted = calculatePkh(base);
  const asIncome = calculatePkh({ ...base, otherIncome: 30, travel: { ...travel, reimbursementIncludedInIncome: true } });
  assert.equal(netted.disposableIncome, 449);
  assert.equal(netted.monthlyRate, 224);
  assert.equal(asIncome.disposableIncome, netted.disposableIncome);
  assert.equal(asIncome.monthlyRate, netted.monthlyRate);
});

test("berücksichtigt Fahrtkosten genau einmal im Gesamtergebnis und in Folgeraten", () => {
  const result = calculatePkh(calculationInput({
    netIncome: 2000, employed: true, warmRent: 500, insuranceAndWork: 50,
    travel: { method: "car", distanceKm: 25, reason: "Geprüft" },
    specialBurdens: 20, specialEndDate: "2026-12",
  }));
  assert.equal(result.travelCosts.deduction, 130);
  assert.equal(result.furtherDeductions, 200);
  assert.equal(result.disposableIncome, 399);
  assert.equal(result.monthlyRate, 199);
  assert.deepEqual(result.futureRates, [{ from: "2027-01", monthlyRate: 209 }]);
});

test("liefert den lokalen PKH/VKH-Ratenrechner aus", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<html lang="de"[^>]*>/i);
  assert.match(html, new RegExp(`<title>${escapeRegExp(SEO_TITLE)}<\\/title>`, "i"));
  assert.equal((html.match(/rel="canonical"/gi) ?? []).length, 1);
  assert.match(html, new RegExp(`<link[^>]+rel="canonical"[^>]+href="${escapeRegExp(PUBLIC_SITE_URL)}"`, "i"));
  assert.equal((html.match(/rel="sitemap"/gi) ?? []).length, 1);
  assert.match(html, new RegExp(`<link[^>]+rel="sitemap"[^>]+href="${escapeRegExp(PUBLIC_SITEMAP_URL)}"`, "i"));
  assert.match(html, /<meta[^>]+name="robots"[^>]+content="index, follow"/i);
  assert.match(html, /<meta[^>]+property="og:type"[^>]+content="website"/i);
  assert.match(html, new RegExp(`<meta[^>]+property="og:url"[^>]+content="${escapeRegExp(PUBLIC_SITE_URL)}"`, "i"));
  assert.match(html, /<meta[^>]+name="twitter:card"[^>]+content="summary_large_image"/i);

  const structuredDataMatch = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(structuredDataMatch, "JSON-LD fehlt im öffentlichen SSR-Artefakt");
  const structuredData = JSON.parse(structuredDataMatch[1]);
  assert.equal(structuredData["@type"], "WebApplication");
  assert.equal(structuredData.name, SEO_TITLE);
  assert.equal(structuredData.url, PUBLIC_SITE_URL);
  assert.equal(structuredData.description, SEO_DESCRIPTION);
  assert.match(html, /Monatsrate für Prozess- und Verfahrenskostenhilfe/);
  assert.match(html, /§ 115 ZPO/);
  assert.match(html, /Lokal &amp; datensparsam/);
  assert.match(html, /Freibetrag der Partei/);
  assert.doesNotMatch(html, /class="allowance-line fixed"/);
  assert.match(html, /Voraussichtliche Monatsrate/);
  assert.match(html, />Drucken<\/button>/);
  assert.match(html, />Als PDF speichern<\/button>/);
  assert.match(html, /Im Druckdialog als Ziel/);
  assert.match(html, /class="print-document"/);
  assert.match(html, /Berechnungsvermerk/);
  assert.match(html, /Summe sämtlicher Abzüge/);
  assert.match(html, /Voraussichtliche Monatsrate aus Einkommen/);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton|Your site is taking shape/i);
});

test("erzeugt eine statisch crawlbare und kanonische GitHub-Pages-Ausgabe", async () => {
  await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build:pages"], {
    cwd: PROJECT_ROOT,
    maxBuffer: 10 * 1024 * 1024,
  });

  const html = await readFile(new URL("../pages-dist/index.html", import.meta.url), "utf8");

  assert.match(html, new RegExp(`<title>${escapeRegExp(SEO_TITLE)}<\\/title>`, "i"));
  assert.match(html, new RegExp(`<meta[^>]+name="description"[^>]+content="${escapeRegExp(SEO_DESCRIPTION)}"`, "i"));
  assert.match(html, new RegExp(`<h1>${escapeRegExp(SEO_HEADING)}<\\/h1>`, "i"));
  assert.match(html, /Monatsrate für Prozess- und Verfahrenskostenhilfe nach § 115 ZPO überschlägig berechnen/);
  assert.doesNotMatch(html, /<div id="root"><\/div>/i);

  assert.equal((html.match(/rel="canonical"/gi) ?? []).length, 1);
  assert.match(html, new RegExp(`<link[^>]+rel="canonical"[^>]+href="${escapeRegExp(PUBLIC_SITE_URL)}"`, "i"));
  assert.match(html, /<meta[^>]+name="robots"[^>]+content="index, follow"/i);
  assert.match(html, /<meta[^>]+property="og:type"[^>]+content="website"/i);
  assert.match(html, new RegExp(`<meta[^>]+property="og:url"[^>]+content="${escapeRegExp(PUBLIC_SITE_URL)}"`, "i"));
  assert.match(html, /<meta[^>]+property="og:locale"[^>]+content="de_DE"/i);
  assert.match(html, /<meta[^>]+name="twitter:card"[^>]+content="summary_large_image"/i);
  assert.match(html, new RegExp(`<link[^>]+rel="sitemap"[^>]+href="${escapeRegExp(PUBLIC_SITEMAP_URL)}"`, "i"));

  const structuredDataMatch = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(structuredDataMatch, "JSON-LD fehlt");
  const structuredData = JSON.parse(structuredDataMatch[1]);
  assert.equal(structuredData["@context"], "https://schema.org");
  assert.equal(structuredData["@type"], "WebApplication");
  assert.equal(structuredData.name, SEO_TITLE);
  assert.equal(structuredData.url, PUBLIC_SITE_URL);
  assert.equal(structuredData.description, SEO_DESCRIPTION);
  assert.equal(structuredData.inLanguage, "de-DE");
  assert.equal(structuredData.isAccessibleForFree, true);
  assert.equal(structuredData.offers.price, "0");
  assert.equal(structuredData.image, `${PUBLIC_SITE_URL}social-card.png`);
  assert.match(html, /<meta[^>]+property="og:image"[^>]+content="https:\/\/flathack.github.io\/PKH-VKH-Rechner\/social-card.png"/);
  for (const question of ["Welche Angaben brauche ich?", "Kann ich Fahrtkosten zur Arbeit abziehen?", "Werden meine Berechnungsdaten gespeichert?"]) {
    assert.ok(html.includes(question), `Ohne JavaScript fehlender Inhalt: ${question}`);
  }
  assert.match(html, /rel="icon"[^>]+type="image\/svg\+xml"/);
  const manifest = JSON.parse(await readFile(new URL("../pages-dist/site.webmanifest", import.meta.url), "utf8"));
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.icons.length, 2);
  for (const [name, width, height] of [["favicon-48.png", 48, 48], ["apple-touch-icon.png", 180, 180], ["icon-192.png", 192, 192], ["icon-512.png", 512, 512], ["social-card.png", 1200, 630]]) {
    const png = await readFile(new URL(`../pages-dist/${name}`, import.meta.url));
    assert.equal(png.readUInt32BE(16), width, name);
    assert.equal(png.readUInt32BE(20), height, name);
  }

  const sitemap = await readFile(new URL("../pages-dist/sitemap.xml", import.meta.url), "utf8");
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.equal((sitemap.match(/<url>/g) ?? []).length, 1);
  assert.match(sitemap, new RegExp(`<loc>${escapeRegExp(PUBLIC_SITE_URL)}<\\/loc>`));
  assert.doesNotMatch(`${html}\n${sitemap}`, /__SEO_[A-Z_]+__/);
});

test("enthält keinen rechtlichen Disclaimer mehr", async () => {
  const response = await render();
  const html = await response.text();
  const [pageSource, css, readme] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);

  for (const output of [html, pageSource, css, readme]) {
    assert.doesNotMatch(output.replace(/\s+/g, " "), REMOVED_DISCLAIMER_PATTERN);
  }
});

test("verwendet die amtlichen Freibeträge der PKHB 2027", () => {
  assert.deepEqual(ALLOWANCE_SETS, {
    bund: {
      label: "Übriges Bundesgebiet",
      employed: 282,
      party: 619,
      adult: 496,
      teen: 518,
      child: 429,
      youngChild: 393,
    },
    ffb: {
      label: "Landkreis Fürstenfeldbruck",
      employed: 282,
      party: 619,
      adult: 496,
      teen: 518,
      child: 429,
      youngChild: 393,
    },
    muenchen: {
      label: "Landeshauptstadt München",
      employed: 296,
      party: 650,
      adult: 519,
      teen: 541,
      child: 446,
      youngChild: 407,
    },
    landkreisMuenchen: {
      label: "Landkreis München",
      employed: 290,
      party: 637,
      adult: 510,
      teen: 534,
      child: 441,
      youngChild: 404,
    },
  });
});

test("berechnet und rundet Monatsraten nach § 115 Abs. 2 ZPO", () => {
  assert.equal(calculateMonthlyRate(-100), 0);
  assert.equal(calculateMonthlyRate(19.99), 0);
  assert.equal(calculateMonthlyRate(20), 10);
  assert.equal(calculateMonthlyRate(599.99), 299);
  assert.equal(calculateMonthlyRate(600), 300);
  assert.equal(calculateMonthlyRate(601.75), 301);
  assert.equal(calculateMonthlyRate(32.37 - 0.37), 16);
  assert.equal(calculateMonthlyRate(34.80 - 14.80), 10);
});

test("wählt den Rechtsstand nach Bewilligungsdatum und sperrt unbekannte Jahre", () => {
  assert.equal(legalDataForDate("2025-12-31")?.legalBasis.shortName, "PKHB 2025");
  assert.equal(legalDataForDate("2026-01-01")?.legalBasis.shortName, "PKHB 2026");
  assert.deepEqual(legalDataForDate("2025-01-01")?.allowanceSets.bund, {
    label: "Übriges Bundesgebiet", employed: 282, party: 619,
    adult: 496, teen: 518, child: 429, youngChild: 393,
  });
  assert.equal(legalDataForDate("2025-01-01")?.sources.pkhb.url, "https://www.gesetze-im-internet.de/pkhb_2025/----.html");
  assert.equal(legalDataForDate("2024-12-31"), null);
  assert.deepEqual(legalDataForDate("2026-12-31")?.allowanceSets.ffb, {
    label: "Landkreis Fürstenfeldbruck", employed: 295, party: 649,
    adult: 520, teen: 540, child: 443, youngChild: 408,
  });
  assert.equal(legalDataForDate("2026-12-31")?.legalBasis.citation, "BGBl. 2025 I Nr. 360");
  assert.equal(legalDataForDate("2027-01-01")?.legalBasis.shortName, "PKHB 2027");
  for (const [approvalDate, rate] of [["2026-12-31", 200], ["2027-01-01", 215]]) {
    const law = legalDataForDate(approvalDate);
    assert.ok(law);
    assert.equal(calculatePkh(calculationInput({ location: "ffb", approvalDate, netIncome: 1049, employed: false }), law).monthlyRate, rate);
  }
  assert.equal(legalDataForDate("2028-01-01"), null);
  assert.equal(legalDataForDate("2026-02-30"), null);
});

test("prüft die Vier-Raten-Grenze einschließlich des einzusetzenden Vermögens", () => {
  const input = calculationInput({ netIncome: 1500, employed: false, assetContribution: 100, estimatedCosts: 1662 });
  const result = calculatePkh(input);
  assert.equal(result.monthlyRate, 581);
  assert.equal(result.fourRateThreshold, 2424);
  assert.equal(result.costExclusion, true);
  assert.equal(result.installmentsToCoverCosts, 3);
  assert.equal(result.costsCoveredWithinCap, true);
  assert.equal(calculatePkh({ ...input, estimatedCosts: 2424 }).costExclusion, true);
  assert.equal(calculatePkh({ ...input, estimatedCosts: 2424.01 }).costExclusion, false);
  assert.equal(calculatePkh({ ...input, estimatedCosts: null }).costExclusion, null);
  assert.equal(calculatePkh({ ...input, estimatedCosts: 40000 }).costsCoveredWithinCap, false);
});

test("unterscheidet fehlende Angaben zur Wohnkostenaufteilung von null Euro", () => {
  const input = calculationInput({ netIncome: 2000, warmRent: 900, housingMode: "income", otherHouseholdIncome: null });
  assert.equal(calculatePkh(input).housingIncomplete, true);
  assert.equal(calculatePkh({ ...input, otherHouseholdIncome: 0 }).housingIncomplete, false);
  assert.equal(calculatePkh({ ...input, housingMode: "manual", manualHousingShare: 250 }).housingShare, 250);
  assert.equal(calculatePkh({ ...input, housingMode: "manual", manualHousingShare: 1000 }).housingShare, 900);
});

test("ordnet monatliche und jährliche Einzelbeträge nur dem gewählten Empfänger zu", () => {
  const items = [
    { recipient: "party", period: "annual", amount: 1000 },
    { recipient: "party", period: "monthly", amount: 25.15 },
    { recipient: "dependent-1", period: "monthly", amount: 300 },
  ];
  assert.equal(monthlyIncome(items[0]), 83.33);
  assert.equal(incomeForRecipient(items, "party"), 108.48);
  assert.equal(incomeForRecipient(items, "dependent-1"), 300);
  assert.equal(incomeForRecipient(items, "spouse"), 0);
});

test("berechnet Folgeraten nach mehreren befristeten Belastungen", () => {
  const result = calculatePkh(calculationInput({
    netIncome: 2000,
    specialBurdens: 100,
    specialEndDate: "2026-12",
    customDeductions: [{ amount: 50, endMonth: "2027-01" }],
  }));
  assert.equal(nextMonth("2026-12"), "2027-01");
  assert.deepEqual(result.futureRates, [
    { from: "2027-01", monthlyRate: 1031 },
    { from: "2027-02", monthlyRate: 1081 },
  ]);
  assert.equal(calculatePkh(calculationInput({ approvalDate: "2027-02-01", specialBurdens: 100, specialEndDate: "2027-01" })).expiredBurdenInput, true);
});

test("zieht bei bereits bereinigtem Partnereinkommen nichts doppelt ab", () => {
  const base = calculationInput({ netIncome: 2000, spouse: true, spouseIncome: 500, spouseEmployed: true, spouseIncomeDeductions: 100 });
  assert.equal(calculatePkh(base).spouseAllowance, 501);
  assert.equal(calculatePkh({ ...base, spouseIncomeAlreadyAdjusted: true }).spouseAllowance, 119);
});

test("zeigt den individuellen Freibetrag hinzugefügter Personen an", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /className="dependent-allowance"/);
  assert.match(page, /calculateDependentDeduction\(effectiveDependents\[index\], allowanceSets\[location\]\)/);
  assert.match(page, /nach Einkommensanrechnung/);
  assert.match(page, /0–5 Jahre/);
  assert.match(page, /6–13 Jahre/);
  assert.match(page, /14–17 Jahre/);
  assert.match(page, /ab 18 Jahre/);
  assert.match(page, /ab 18 Jahre und erwerbstätig/);
  assert.match(page, /14–17 Jahre und erwerbstätig/);
  assert.doesNotMatch(page, /0–6 Jahre|7–14 Jahre|15–17 Jahre/);
});

test("bietet Unterhaltszahlungen je Person als Alternative zum Freibetrag an", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");

  assert.match(page, /deductionMode:\s*"allowance"/);
  assert.match(page, /maintenancePayment:\s*0/);
  assert.match(page, /Freibetrag verwenden/);
  assert.match(page, /Unterhaltszahlung verwenden/);
  assert.match(page, /Monatliche Unterhaltszahlung/);
  assert.match(page, /calculateDependentDeduction\(effectiveDependents\[index\], allowanceSets\[location\]\)/);
  assert.match(page, /person\.deductionMode === "maintenance" \? "Unterhaltszahlung" : "Freibetrag"/);
});

test("berücksichtigt Erwerbstätigkeit bei volljährigen unterhaltenen Personen", () => {
  const allowances = ALLOWANCE_SETS.bund;
  assert.equal(calculateDependentAllowance("adult", 200, allowances), 296);
  assert.equal(calculateDependentAllowance("adultEmployed", 200, allowances), 496);
  assert.equal(calculateDependentAllowance("adultEmployed", 300, allowances), 478);
  assert.equal(calculateDependentAllowance("adultEmployed", 1_000, allowances), 0);
  assert.equal(calculateDependentAllowance("teen", 600, allowances), 0);
  assert.equal(calculateDependentAllowance("teenEmployed", 600, allowances), 200);
});

test("setzt die gewählte Unterhaltszahlung statt des Personenfreibetrags an", () => {
  const withAllowance = calculatePkh(calculationInput({
    netIncome: 2_000,
    dependents: [{
      kind: "adult",
      ownIncome: 0,
      deductionMode: "allowance",
      maintenancePayment: 300,
    }],
  }));
  const withMaintenancePayment = calculatePkh(calculationInput({
    netIncome: 2_000,
    dependents: [{
      kind: "adult",
      ownIncome: 0,
      deductionMode: "maintenance",
      maintenancePayment: 300,
    }],
  }));

  assert.equal(withAllowance.dependentAllowance, 496);
  assert.equal(withAllowance.disposableIncome, 885);
  assert.equal(withMaintenancePayment.dependentAllowance, 300);
  assert.equal(withMaintenancePayment.disposableIncome, 1_081);
  assert.equal(withMaintenancePayment.monthlyRate, 781);
});

test("bereinigt Einkommen einer erwerbstätigen Partnerperson", () => {
  const allowances = ALLOWANCE_SETS.bund;
  assert.equal(calculateSpouseAllowance(500, false, allowances), 119);
  assert.equal(calculateSpouseAllowance(500, true, allowances), 401);
});

test("berechnet den vollständigen Rechenweg centgenau", () => {
  const result = calculatePkh(calculationInput({
    netIncome: 2_000,
    otherIncome: 100,
    annualPayments: 1_200,
    employed: true,
    warmRent: 500,
    insuranceAndWork: 100,
    customDeductions: [{ amount: 50, description: "Testabzug" }],
  }));

  assert.equal(result.grossMonthlyIncome, 2_200);
  assert.equal(result.totalAllowances, 901);
  assert.equal(result.furtherDeductions, 150);
  assert.equal(result.disposableIncome, 649);
  assert.equal(result.monthlyRate, 349);
});

test("wendet Wohnkosten- und Personenberechnung gemeinsam an", () => {
  const result = calculatePkh(calculationInput({
    netIncome: 2_400,
    spouse: true,
    spouseEmployed: true,
    spouseIncome: 500,
    dependents: [{ kind: "teenEmployed", ownIncome: 600 }],
    warmRent: 900,
    housingMode: "heads",
    householdPeople: 3,
  }));

  assert.equal(result.spouseAllowance, 401);
  assert.equal(result.dependentAllowance, 200);
  assert.equal(result.housingShare, 300);
  assert.equal(result.disposableIncome, 880);
  assert.equal(result.monthlyRate, 580);
});

test("unterstützt mehrere beschriftete individuelle Abzüge", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /Weitere individuelle Abzüge/);
  assert.match(page, /addCustomDeduction/);
  assert.match(page, /deduction-description-/);
  assert.match(page, /customDeductionTotal/);
  assert.match(page, /item\.description\.trim\(\)/);
});

test("unterdrückt Browser-Kopf- und Fußzeilen in der Druckfassung", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /@page\s*{[^}]*size:\s*A4 portrait;[^}]*margin:\s*0;/s);
  assert.match(css, /\.print-document\s*{[^}]*width:\s*210mm;[^}]*min-height:\s*297mm;[^}]*padding:\s*18mm 20mm 17mm;/s);
});

test("stellt einen automatischen Single-HTML-Release bereit", async () => {
  const [packageJson, releaseWorkflow, buildScript, readme] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"),
    readFile(new URL("../scripts/build-single-html.mjs", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);

  assert.match(packageJson, /"build:single":\s*"node scripts\/build-single-html\.mjs"/);
  assert.match(releaseWorkflow, /tags:\s*\n\s*- "v\*"/);
  assert.match(releaseWorkflow, /id:\s*artifacts/);
  assert.match(releaseWorkflow, /steps\.artifacts\.outputs\.html/);
  assert.match(releaseWorkflow, /steps\.artifacts\.outputs\.checksum/);
  assert.match(releaseWorkflow, /ref:\s*refs\/tags\/\$\{\{\s*steps\.release\.outputs\.tag\s*\}\}/);
  assert.match(releaseWorkflow, /GITHUB_EVENT_NAME/);
  assert.doesNotMatch(releaseWorkflow, /GITHUB_REF_TYPE/);
  assert.match(releaseWorkflow, /persist-credentials:\s*false/);
  assert.match(releaseWorkflow, /group:\s*single-html-release/);
  assert.equal(releaseWorkflow.match(/node scripts\/verify-release-tag\.mjs/g)?.length, 2);
  assert.match(releaseWorkflow, /id:\s*verification/);
  assert.match(releaseWorkflow, /steps\.verification\.outputs\.sha/);
  assert.ok(releaseWorkflow.lastIndexOf("node scripts/verify-release-tag.mjs") < releaseWorkflow.indexOf("GH_TOKEN:"));
  const publishStep = releaseWorkflow.slice(releaseWorkflow.indexOf("- name: Create or update GitHub release"));
  const inlineTagVerification = publishStep.indexOf("verify_remote_tag");
  const releaseOperation = publishStep.indexOf("gh release");
  assert.ok(inlineTagVerification >= 0 && inlineTagVerification < releaseOperation);
  assert.ok(publishStep.lastIndexOf("verify_remote_tag") > releaseOperation);
  assert.match(publishStep, /--target "\$RELEASE_SHA"/);
  assert.doesNotMatch(publishStep, /GITHUB_SHA/);
  assert.match(publishStep, /gh release delete-asset/);
  assert.match(publishStep, /gh release delete "\$RELEASE_TAG"/);
  assert.match(releaseWorkflow, /--verify-tag/);
  assert.doesNotMatch(releaseWorkflow, /PKH-VKH-Rechner-2026\.html/);
  assert.match(buildScript, /legal-data\.json/);
  assert.match(buildScript, /legalData\.calculationYear/);
  assert.match(buildScript, /process\.env\.GITHUB_OUTPUT/);
  assert.doesNotMatch(buildScript, /PKH-VKH-Rechner-2026\.html/);
  assert.match(buildScript, /createHash\("sha256"\)/);
  assert.match(readme, /github\.com\/flathack\/PKH-VKH-Rechner\/releases\/latest/);
  assert.doesNotMatch(readme, /PKH-VKH-Rechner-2026\.html|PKHB 2026|BGBl\. 2025 I Nr\. 360/);
});

test("verifiziert einen kanonischen Release-Tag gegen Checkout und Paketversion", async () => {
  const tempDirectory = await mkdtemp(join(tmpdir(), "pkh-vkh-release-tag-test-"));
  const remoteDirectory = join(tempDirectory, "remote.git");
  const repositoryDirectory = join(tempDirectory, "repository");
  const verificationScript = join(PROJECT_ROOT, "scripts", "verify-release-tag.mjs");
  const releaseEnvironment = { ...process.env, RELEASE_TAG: "v1.2.3" };
  const git = (...args) => execFileAsync("git", args, { cwd: repositoryDirectory });
  const assertVerificationRejects = (env, expectedError) => assert.rejects(
    execFileAsync(process.execPath, [verificationScript], { cwd: repositoryDirectory, env }),
    (error) => {
      assert.match(String(error.stderr), expectedError);
      return true;
    },
  );

  try {
    await execFileAsync("git", ["init", "--bare", remoteDirectory]);
    await execFileAsync("git", ["init", repositoryDirectory]);
    await git("config", "user.name", "Release Test");
    await git("config", "user.email", "release-test@example.invalid");
    await git("remote", "add", "origin", remoteDirectory);
    await writeFile(join(repositoryDirectory, "package.json"), '{"version":"1.2.3"}\n');
    await writeFile(join(repositoryDirectory, "marker.txt"), "tag commit\n");
    await git("add", "package.json", "marker.txt");
    await git("commit", "-m", "tag commit");
    const { stdout: taggedCommit } = await git("rev-parse", "HEAD");
    await git("tag", "-a", "v1.2.3", "-m", "v1.2.3");
    await git("tag", "-a", "v9.9.9", "-m", "v9.9.9");
    await git("push", "origin", "HEAD:refs/heads/main", "refs/tags/v1.2.3", "refs/tags/v9.9.9");

    await git("switch", "-c", "v1.2.3");
    await assertVerificationRejects(releaseEnvironment, /nicht detached/);

    await writeFile(join(repositoryDirectory, "marker.txt"), "same-named branch\n");
    await git("add", "marker.txt");
    await git("commit", "-m", "same-named branch");
    const { stdout: differentDispatchCommit } = await git("rev-parse", "HEAD");
    await git("push", "origin", "HEAD:refs/heads/v1.2.3");
    await git("checkout", "--detach", "HEAD");

    await assertVerificationRejects(releaseEnvironment, /entspricht nicht dem Tag-Ziel/);

    await git("checkout", "--detach", "refs/tags/v1.2.3");
    const githubOutput = join(tempDirectory, "github-output");
    await assert.doesNotReject(execFileAsync(process.execPath, [verificationScript], {
      cwd: repositoryDirectory,
      env: {
        ...releaseEnvironment,
        GITHUB_OUTPUT: githubOutput,
        GITHUB_SHA: differentDispatchCommit.trim(),
      },
    }));
    assert.equal((await readFile(githubOutput, "utf8")).trim(), `sha=${taggedCommit.trim()}`);

    await writeFile(join(repositoryDirectory, "package.json"), '{"version":"1.2.4"}\n');
    await git("add", "package.json");
    await git("commit", "-m", "lightweight tag commit");
    await git("tag", "v1.2.4");
    await git("push", "origin", "refs/tags/v1.2.4");
    await git("checkout", "--detach", "refs/tags/v1.2.4");
    await assertVerificationRejects(
      { ...process.env, RELEASE_TAG: "v1.2.4" },
      /muss annotiert sein/,
    );
    await git("checkout", "--detach", "refs/tags/v1.2.3");

    await writeFile(join(repositoryDirectory, "marker.txt"), "dirty tracked checkout\n");
    await assertVerificationRejects(releaseEnvironment, /getrackte Änderungen/);
    await git("checkout", "--", "marker.txt");

    await assertVerificationRejects(
      { ...process.env, RELEASE_TAG: "v9.9.9" },
      /Paketversion und Release-Tag stimmen nicht überein/,
    );

    await execFileAsync("git", ["--git-dir", remoteDirectory, "update-ref", "refs/tags/v1.2.3", differentDispatchCommit.trim()]);
    await assertVerificationRejects(releaseEnvironment, /Lokaler und kanonischer Remote-Tag stimmen nicht überein/);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test("erzeugt maschinenlesbare Release-Pfade mit gültiger SHA-256-Prüfsumme", async () => {
  const tempDirectory = await mkdtemp(join(tmpdir(), "pkh-vkh-release-test-"));
  const githubOutput = join(tempDirectory, "github-output");

  try {
    await execFileAsync(process.execPath, ["scripts/build-single-html.mjs"], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, GITHUB_OUTPUT: githubOutput },
      maxBuffer: 10 * 1024 * 1024,
    });

    const outputLines = (await readFile(githubOutput, "utf8")).trim().split("\n");
    const outputs = Object.fromEntries(outputLines.map((line) => line.split("=", 2)));
    assert.deepEqual(Object.keys(outputs).sort(), ["checksum", "html"]);

    const htmlPath = resolve(PROJECT_ROOT, outputs.html);
    const checksumPath = resolve(PROJECT_ROOT, outputs.checksum);
    const html = await readFile(htmlPath);
    const htmlText = html.toString("utf8");
    const [expectedHash, expectedFilename] = (await readFile(checksumPath, "utf8")).trim().split(/\s+/);
    const actualHash = createHash("sha256").update(html).digest("hex");

    assert.equal(expectedFilename, basename(htmlPath));
    assert.equal(actualHash, expectedHash);
    assert.doesNotMatch(htmlText.replace(/\s+/g, " "), REMOVED_DISCLAIMER_PATTERN);
    assert.match(htmlText, new RegExp(`<title>${escapeRegExp(SEO_TITLE)}<\\/title>`, "i"));
    assert.match(htmlText, new RegExp(`<h1>${escapeRegExp(SEO_HEADING)}<\\/h1>`, "i"));
    assert.doesNotMatch(htmlText, /rel="(?:canonical|sitemap)"|application\/ld\+json/i);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

 test("zieht eigenes Einkommen bei Kindern und weiteren Personen bis auf null vom Freibetrag ab", () => {
  const allowances = ALLOWANCE_SETS.bund;
  for (const kind of ["youngChild", "child", "teen", "adult"]) {
    assert.equal(calculateDependentAllowance(kind, 100, allowances), allowances[kind] - 100);
    assert.equal(calculateDependentAllowance(kind, allowances[kind], allowances), 0);
    assert.equal(calculateDependentAllowance(kind, allowances[kind] + 100, allowances), 0);
  }
});
