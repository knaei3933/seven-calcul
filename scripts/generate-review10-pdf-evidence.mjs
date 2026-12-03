import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const baseURL = process.env.REVIEW10_BASE_URL ?? "http://127.0.0.1:3111";
const email = process.env.REVIEW10_EMAIL ?? "admin@pouch-review10.test";
const password = process.env.REVIEW10_PASSWORD ?? "review10-local-password";
const outputDirectory = ".verification/quote-pdf-evidence";

function draft({ sale, skuCount = 1, chamberCount = 1, liquidCount = 1 }) {
  const names = Array.from({ length: skuCount }, (_, index) => `バルク${index + 1}`);
  const liquids = Array.from({ length: liquidCount }, (_, index) => ({
    liquidName: `液${index + 1}`,
    bulkUnitPriceYen: "1",
    usageMl: String(1000 + index),
    testFillMl: "500",
    initialChargeMl: "2000",
    costYen: String(1000 + index),
  }));
  return {
    quotationNumber: `R10-${Date.now().toString(36).toUpperCase()}-${skuCount}-${sale ? "sale" : "supply"}`,
    revisionOf: "",
    issueDate: new Date().toISOString().slice(0, 10),
    validUntil: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    customerName: "検証株式会社",
    customerPostalCode: "650-0001",
    customerTelephone: "078-000-0000",
    customerAddress: "兵庫県神戸市中央区検証1-2-3",
    customerEmail: "review10@example.co.jp",
    documentEnglish: "QUOTATION",
    documentHeading: "お見積書",
    issuerName: "株式会社セブン化学",
    issuerEnglishName: "SEVEN CHEMICAL CO., LTD.",
    issuerPostalCode: "〒582-0017",
    issuerAddress: "大阪府柏原市太平寺1丁目12番1号",
    issuerTelephone: "TEL 072-971-0726",
    issuerFax: "FAX 072-971-5800",
    issuerWebsite: "https://7chemical.co.jp/",
    productSummary: names.join(" / "),
    productName: names.join(" / "),
    sizeSummary: `60×80mm / ${chamberCount}連`,
    quantity: "10000",
    skuNames: names,
    fillingCostPerPiece: "53.8",
    bulkCostPerPiece: sale ? "48.6" : "0",
    pricingFillingCostPerPiece: "53.8",
    filmCostPerPiece: "20.1",
    filmMeterPrice: "402",
    filmOrderLengthM: "500",
    calculationFilmTotal: "201000",
    totalCostPerPiece: "73.9",
    targetMargin: "0.4",
    taxRatePercent: "10",
    customLotCost: skuCount >= 10 ? "30000" : "0",
    customQuantity: "1",
    setupCost: liquidCount >= 5 ? "20000" : "0",
    setupQuantity: "1",
    copperPlateCostPerPiece: skuCount >= 10 ? "2.2" : "0",
    copperPlateCostYen: skuCount >= 10 ? "22000" : "0",
    copperColorCount: skuCount >= 10 ? "4" : "0",
    orderPatternCount: skuCount >= 10 ? "1" : "0",
    deliverablePatternLengthM: skuCount >= 10 ? "5500" : "0",
    notes: "検証備考。".repeat(4),
    footerNote: "本お見積りに関するご不明点は、下記連絡先までお気軽にお問い合わせください。",
    calculationVersion: "simulator-linked",
    resultHash: `review10-${skuCount}-${chamberCount}-${liquidCount}-${sale ? "sale" : "supply"}`,
    calculationChecklistSnapshot: {
      checklistVersion: "2026-09.3",
      connectedChambers: chamberCount,
      fillingMethod: "hopper",
      fillMlPerChamber: "15",
      totalFillMlPerPouch: String(15 * chamberCount),
      bulkUsageMl: String(liquids.reduce((total, liquid) => total + Number(liquid.usageMl), 0)),
      bulkCost: sale ? "486000" : "0",
      bulkUnitPrice: "1",
      liquids,
      skus: names.map((name, index) => ({
        name,
        quantity: String(Math.floor(10000 / skuCount)),
        fillMlPerChamber: "15",
        colorCount: "4",
        requiredLengthM: "500",
        orderLengthM: "500",
        webWidthMm: 356,
        multiplier: 1,
      })),
    },
  };
}

const scenarios = [
  { name: "v10-a-sku1", options: { sale: true } },
  { name: "v10-b-sku5-liquids2", options: { sale: true, skuCount: 5, chamberCount: 2, liquidCount: 2 } },
  { name: "v10-c-worst", options: { sale: true, skuCount: 10, chamberCount: 4, liquidCount: 40 } },
  { name: "v10-d-supply", options: { sale: false } },
];

await mkdir(outputDirectory, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  baseURL,
  viewport: { width: 1280, height: 1000 },
});
const loginPage = await context.newPage();
await loginPage.goto("/login?next=%2F");
await loginPage.getByTestId("login-email").fill(email);
await loginPage.getByTestId("login-password").fill(password);
await loginPage.getByTestId("login-submit").click();
await loginPage.waitForURL(new RegExp(`${baseURL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/$`));
await loginPage.close();

for (const scenario of scenarios) {
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss());
  page.on("console", (message) => {
    if (message.text().includes("[quote-fit]")) console.error(message.text());
  });
  await page.addInitScript((value) => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem("pouch-quotation-draft-v1", value);
  }, JSON.stringify(draft(scenario.options)));
  await page.goto("/quote", { waitUntil: "domcontentloaded" });
  await page.getByTestId("fill-test-data").click();
  await page.waitForFunction(() => Boolean(document.querySelector(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale")), undefined, { timeout: 10000 });
  const fitScale = Number(await page.evaluate(() => document.querySelector(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale")));
  console.error(scenario.name, "fitScale", fitScale);
  console.error(scenario.name, await page.evaluate(() => Array.from(document.querySelector(".quote-a4-fit")?.children ?? []).map((node) => `${node.tagName}.${node.className}:${Math.round(node.getBoundingClientRect().height / (Number(document.querySelector(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale")) || 1))}`).join(" | ")));
  const html = await page.evaluate((scale) => {
    const preview = document.getElementById("quote-preview");
    if (!(preview instanceof HTMLElement)) throw new Error("preview missing");
    const clone = preview.cloneNode(true);
    clone.style.setProperty("--quote-a4-fit-scale", String(scale));
    clone.style.margin = "0";
    clone.style.boxShadow = "none";
    clone.querySelectorAll(".sheet-editable").forEach((node) => {
      node.style.background = "transparent";
      node.style.borderBottomColor = "transparent";
      node.style.boxShadow = "none";
    });
    let css = "";
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        css += `${Array.from(sheet.cssRules).map((rule) => rule.cssText).join("\n")}\n`;
      } catch {}
    }
    css = css.replace(/url\((['"]?)(?!['"]?data:)([^)'"]+)\1\)/g, (_match, quote, url) => `url(${quote}${new URL(url, document.baseURI).href}${quote})`);
    const fontFaces = performance.getEntriesByType("resource").map((entry) => entry.name)
      .filter((url) => /NotoSansJP[^"')]+\.ttf$/i.test(url))
      .map((url) => `@font-face { font-family: "notoSansJP"; font-weight: ${/Bold/i.test(url) ? 700 : 400}; src: url("${url}") format("truetype"); }`)
      .join("\n");
    css = `${fontFaces}\n${css}`;
    clone.querySelectorAll("img").forEach((image) => {
      image.src = new URL(image.getAttribute("src") ?? "", document.baseURI).href;
    });
    const csp = [
      "default-src 'none'", "style-src 'unsafe-inline'", `img-src ${new URL(document.baseURI).origin} data:`,
      `font-src ${new URL(document.baseURI).origin} data:`, "script-src 'none'", "base-uri 'none'", "form-action 'none'",
    ].join("; ");
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>@page { size: 210mm 297mm; margin: 0; } html, body { margin: 0; padding: 0; background: white; }</style><style>${css}</style></head><body>${clone.outerHTML}</body></html>`;
  }, fitScale);
  const response = await context.request.post("/api/quotations/preview-pdf", {
    headers: { "Content-Type": "application/json", Origin: baseURL },
    data: { html, fitScale },
  });
  if (response.status() < 200 || response.status() >= 300) {
    console.error(scenario.name, "PDF API", response.status(), await response.text());
    throw new Error(`${scenario.name} PDF generation failed`);
  }
  await writeFile(`${outputDirectory}/${scenario.name}.pdf`, Buffer.from(await response.body()));
  await page.close();
}

await browser.close();
console.log(`created ${scenarios.length} PDFs in ${outputDirectory}`);
