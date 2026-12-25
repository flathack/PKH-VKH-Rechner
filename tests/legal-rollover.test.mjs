import assert from "node:assert/strict";
import test from "node:test";
import { calculatePkh, legalDataForDate } from "../app/pkh-law.mjs";

const keys = ["employed", "party", "adult", "teen", "child", "youngChild"];
const bund = [282, 619, 496, 518, 429, 393];
const ffb2026 = [295, 649, 520, 540, 443, 408];
const muenchen = [296, 650, 519, 541, 446, 407];
const landkreisMuenchen = [290, 637, 510, 534, 441, 404];
const rateData = { incomeThreshold: 600, thresholdRate: 300, incomeDivisor: 2, minimumRate: 10, maximumInstallments: 48 };

test("PKHB 2027: alle sechs Freibeträge je Region und vollständige Historie am Jahreswechsel", () => {
  for (const [date, citation, ffb, year] of [
    ["2026-12-31", "BGBl. 2025 I Nr. 360", ffb2026, 2026],
    ["2027-01-01", "BGBl. 2026 I Nr. 420", bund, 2027],
  ]) {
    const law = legalDataForDate(date);
    assert.ok(law, date);
    assert.equal(law.calculationYear, year);
    assert.equal(law.legalBasis.citation, citation);
    assert.equal(law.sources.pkhb.url, `https://www.gesetze-im-internet.de/pkhb_${year}/----.html`);
    assert.deepEqual(law.monthlyRate, rateData);
    assert.equal(law.travelCosts.carMonthlyRatePerKm, 5.2);
    for (const [region, expected] of Object.entries({ bund, ffb, muenchen, landkreisMuenchen })) {
      assert.deepEqual(keys.map((key) => law.allowanceSets[region][key]), expected, `${date}: ${region}`);
    }
  }
});

const input = {
  netIncome: 1300, employed: true, spouse: false, dependents: [], warmRent: 0,
  housingMode: "full", customDeductions: [],
};

test("Bewilligungsdatum bestimmt die Monatsrate und regionale Halbfreibeträge", () => {
  for (const [date, expected] of [
    ["2026-12-31", { bund: [199, 196.5], ffb: [178, 204], muenchen: [177, 203.5], landkreisMuenchen: [186, 202] }],
    ["2027-01-01", { bund: [199, 196.5], ffb: [199, 196.5], muenchen: [177, 203.5], landkreisMuenchen: [186, 202] }],
  ]) {
    const law = legalDataForDate(date);
    assert.ok(law);
    for (const [location, [rate, half]] of Object.entries(expected)) {
      const base = { ...input, location, approvalDate: date };
      assert.equal(calculatePkh(base, law).monthlyRate, rate, `${date}: ${location}`);
      const child = { kind: "youngChild", deductionMode: "shared", ownIncome: 0, maintenancePayment: 0 };
      assert.equal(calculatePkh({ ...base, dependents: [child] }, law).dependentAllowance, half);
    }
  }
});

test("Fürstenfeldbruck: Folgerate einer Bewilligung 2026 bleibt an deren Rechtsstand gebunden", () => {
  const approvalDate = "2026-12-31";
  const law = legalDataForDate(approvalDate);
  const result = calculatePkh({ ...input, location: "ffb", approvalDate, specialBurdens: 20, specialEndDate: "2026-12" }, law);
  assert.equal(result.monthlyRate, 168);
  assert.deepEqual(result.futureRates, [{ from: "2027-01", monthlyRate: 178 }]);
});
