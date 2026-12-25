import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import legalData from "../../app/legal-data.json" with { type: "json" };

for (const target of ["Pages", "Offline-HTML"]) {
  test(`${target}: Jahreswechsel 2026/2027 mit regionalen Raten und Druckfassung`, async ({ page }) => {
    await page.goto(target === "Pages" ? "./" : pathToFileURL(resolve(`release/PKH-VKH-Rechner-${legalData.calculationYear}.html`)).href);
    await page.locator("#net-income").fill("1300");
    await page.getByText("Partei ist erwerbstätig", { exact: true }).click();
    for (const [date, citation, rates] of [
      ["2026-12-31", "BGBl. 2025 I Nr. 360", { bund: "199", ffb: "178", muenchen: "177", landkreisMuenchen: "186" }],
      ["2027-01-01", "BGBl. 2026 I Nr. 420", { bund: "199", ffb: "199", muenchen: "177", landkreisMuenchen: "186" }],
    ]) {
      const year = date.slice(0, 4);
      await page.locator("#approval-date").fill(date);
      await expect(page.locator(".hero h1")).toHaveText(`PKH- und VKH-Rechner ${year}`);
      for (const [region, rate] of Object.entries(rates)) {
        await page.locator("#location").selectOption(region);
        await expect(page.locator(".result-card .rate")).toHaveText(`${rate},00 €`);
        await expect(page.getByRole("button", { name: "Drucken", exact: true })).toBeEnabled();
        await page.emulateMedia({ media: "print" });
        await expect(page.locator(".print-document")).toContainText(`PKHB ${year}, ${citation}`);
        await expect(page.locator(".print-document")).toContainText(`${rate},00 €`);
        await page.emulateMedia({ media: "screen" });
      }
    }
    await page.locator("#approval-date").fill("2028-01-01");
    await expect(page.getByRole("button", { name: "Drucken", exact: true })).toBeDisabled();
  });
}
