import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const baseURL = process.env.REVIEW10_BASE_URL ?? "http://127.0.0.1:3111";
const email = process.env.REVIEW10_EMAIL ?? "admin@pouch-review10.test";
const password = process.env.REVIEW10_PASSWORD ?? "review10-local-password";
const outputDirectory = ".verification/quote-pdf-evidence";

function calculationInput({ sale, skuCount = 1, chamberCount = 1, liquidCount = 1 }) {
  const names = Array.from({ length: skuCount }, (_, index) => `バルク${index + 1}`);
  const quantities = Array.from({ length: skuCount }, (_, index) => Math.floor(10000 / skuCount));
  const bulkUnitPrice = sale ? "1" : "0";
  const liquidIndexFor = (skuIndex, roomIndex) => {
    if (liquidCount === chamberCount) return roomIndex % liquidCount;
    if (skuCount >= liquidCount) return skuIndex % liquidCount;
    return (skuIndex * chamberCount + roomIndex) % liquidCount;
  };
  const rooms = Array.from({ length: chamberCount }, (_, roomIndex) => roomIndex);
  const skuChambers = names.map((_name, skuIndex) => rooms.map((roomIndex) => ({
    liquidName: `液${liquidIndexFor(skuIndex, roomIndex) + 1}`,
    fillMl: "15",
    bulkUnitPrice,
  })));
  const skuBulkRoomNames = skuChambers.map((chambers) => chambers.map((chamber) => chamber.liquidName));
  return {
    spec: {
      sizeKey: "round-60x80",
      customWidthMm: "60",
      customLengthMm: "80",
      fillMlPerChamber: "15",
      connectedChambers: chamberCount,
      fillingMethod: "hopper",
      fillingLanes: 4,
      isCustom: false,
      colorCount: 4,
      bulkUnitPrice,
      setupCost: skuCount >= 10 ? "20000" : "0",
      setupQuantity: "1",
      skuCount,
      skuQuantities: quantities.map(String),
      skuNames: names.map(() => ""),
      skuBulkNames: names,
      skuBulkUnitPrices: names.map(() => bulkUnitPrice),
      skuFillMlPerChamber: names.map(() => "15"),
      skuColorCounts: names.map(() => "4"),
      skuChambers,
      skuBulkRoomNames,
    },
    quantity: "10000",
    printingMethod: "digital",
    targetMargins: ["0.4"],
  };
}

function draftFromCalculation({ sale, skuCount, chamberCount }, result, setupCost = "0") {
  const names = Array.from({ length: skuCount }, (_, index) => `バルク${index + 1}`);
  const usageBySku = result.bulkUsageBySku ?? [];
  const bulkCost = Number(result.bulkCost);
  const bulkUsage = Number(result.bulkUsageMl);
  const bulkUnitPrice = bulkCost > 0
    ? String(bulkCost / bulkUsage)
    : "0";
  return {
    quotationNumber: `R13-${Date.now().toString(36).toUpperCase()}-${skuCount}-${sale ? "sale" : "supply"}`,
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
    quantity: result.quantity,
    skuNames: names,
    fillingCostPerPiece: String(Number(result.costPerPieceComponents.variableProcessing)
      + Number(result.costPerPieceComponents.fixedLot)),
    bulkCostPerPiece: result.costPerPieceComponents.bulk,
    pricingFillingCostPerPiece: String(Number(result.costPerPieceComponents.variableProcessing)
      + Number(result.costPerPieceComponents.fixedLot)),
    filmCostPerPiece: result.costPerPieceComponents.film,
    filmMeterPrice: result.film.unitPrice,
    filmOrderLengthM: result.film.orderLengthM,
    calculationFilmTotal: result.film.filmTotal,
    totalCostPerPiece: result.totalCostPerPiece,
    targetMargin: "0.4",
    taxRatePercent: "10",
    customLotCost: "0",
    customQuantity: "1",
    setupCost: setupCost ?? "0",
    setupQuantity: "1",
    copperPlateCostPerPiece: result.costPerPieceComponents.copperPlate,
    copperPlateCostYen: "0",
    copperColorCount: "0",
    orderPatternCount: String(result.orderPatternCount ?? 0),
    deliverablePatternLengthM: result.deliverablePatternLengthM ?? "0",
    notes: "検証備考。".repeat(4),
    footerNote: "本お見積りに関するご不明点は、下記連絡先までお気軽にお問い合わせください。",
    calculationVersion: "simulator-linked",
    resultHash: result.audit.resultJsonSha256,
    calculationChecklistSnapshot: {
      checklistVersion: "2026-09.3",
      calculationVersion: result.audit.calculationVersion,
      sourceHash: result.audit.resultJsonSha256,
      resultHash: result.audit.resultJsonSha256,
      printingMethod: result.printingMethod,
      quotationNumber: "",
      customerName: "検証株式会社",
      customerCode: "",
      quantity: result.quantity,
      connectedChambers: result.connectedChambers,
      chamberCount: result.chamberCount,
      widthMm: "60",
      lengthMm: "80",
      pouchWidthMm: "60",
      pouchLengthMm: "80",
      parameters: {},
      fillMlPerChamber: result.fillMlPerChamber,
      totalFillMlPerPouch: result.totalFillMlPerPouch,
      fillingMethod: result.fillingMethod,
      fillingLanes: result.fillingLanes,
      chambers: result.chambers,
      chambersBySku: result.chambersBySku,
      liquids: result.liquids,
      productionLanes: 4,
      bulkUnitPrice,
      bulkLossRate: "0.05",
      bulkUsageMl: result.bulkUsageMl,
      bulkUsageBySku: usageBySku,
      bulkUsageBySkuLiquid: result.bulkUsageBySkuLiquid,
      bulkCost: result.bulkCost,
      bulkInitialChargeMl: result.initialChargeMl,
      bulkTestFillMl: result.testFillMl,
      customCharge: result.customCharge,
      baseProductionSpeedPerMinute: result.baseProductionSpeedPerMinute,
      effectiveProductionSpeed: result.effectiveProductionSpeed,
      lanesPerCycle: result.lanesPerCycle,
      productionRunQuantity: result.productionRunQuantity,
      productionHours: result.productionHours,
      inspectionHours: result.inspectionHours,
      variableProcessingTotal: result.variableProcessingTotal,
      fixedLotCost: result.fixedLotCost,
      totalCostPerPiece: result.totalCostPerPiece,
      costTotal: result.costTotal,
      sellingPrices: result.sellingPrices,
      film: result.film,
      setupCost: result.setupCost,
      setupCostPerPiece: result.setupCostPerPiece,
      setupQuantity: result.setupQuantity,
      skus: names.map((name, index) => ({
        name,
        quantity: usageBySku[index]?.quantity ?? result.quantity,
        fillMlPerChamber: usageBySku[index]?.fillMlPerChamber ?? result.fillMlPerChamber,
        colorCount: "4",
        requiredLengthM: result.film.skuCosts?.[index]?.requiredLengthM ?? result.film.requiredLengthM,
        orderLengthM: result.film.skuCosts?.[index]?.orderLengthM ?? result.film.orderLengthM,
        unitPriceYen: result.film.skuCosts?.[index]?.unitPriceYen,
        multiplier: result.film.skuCosts?.[index]?.multiplier ?? 1,
        webWidthMm: result.film.skuCosts?.[index]?.webWidthMm ?? 0,
        appliedBand: result.film.skuCosts?.[index]?.appliedBand ?? "",
      })),
      orderPatternCount: result.orderPatternCount ?? 1,
      deliverablePatternLengthM: result.deliverablePatternLengthM ?? "0",
      productionPatternLengthM: result.film.orderLengthM,
      sellerProfitCost: result.sellerProfitCost,
    },
  };
}

const scenarios = [
  { name: "v13-a-sku1", options: { sale: true } },
  { name: "v13-b-sku5-liquids2", options: { sale: true, skuCount: 5, chamberCount: 2, liquidCount: 2 } },
  { name: "v13-c-worst", options: { sale: true, skuCount: 10, chamberCount: 4, liquidCount: 4 } },
  { name: "v13-d-supply", options: { sale: false } },
  { name: "v13-e-two-bulk-rooms", options: { sale: true, skuCount: 1, chamberCount: 2, liquidCount: 2 } },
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
  const options = {
    ...scenario.options,
    skuCount: scenario.options.skuCount ?? 1,
    chamberCount: scenario.options.chamberCount ?? 1,
    liquidCount: scenario.options.liquidCount ?? 1,
  };
  const input = calculationInput(options);
  const calculationResponse = await context.request.post("/api/calculate", {
    headers: { "Content-Type": "application/json", Origin: baseURL },
    data: input,
  });
  if (calculationResponse.status() < 200 || calculationResponse.status() >= 300) {
    throw new Error(`calculation failed: ${calculationResponse.status()} ${await calculationResponse.text()}`);
  }
  const calculation = await calculationResponse.json();
  const result = calculation.result;
  const baseBulk = Number(result.fillMlPerChamber) * Number(result.connectedChambers) * Number(result.quantity);
  console.error(scenario.name, "bulk", {
    fillPerPouch: result.totalFillMlPerPouch,
    bodyBulk: baseBulk,
    calculatedBulk: result.bulkUsageMl,
    liquidTotal: (result.liquids ?? []).reduce((total, liquid) => total + Number(liquid.usageMl), 0),
    liquidCount: (result.liquids ?? []).length,
  });
  if (Math.abs(Number(result.bulkUsageMl) - (result.liquids ?? []).reduce((total, liquid) => total + Number(liquid.usageMl), 0)) > 0.001) {
    throw new Error(`${scenario.name}: bulk usage does not equal liquid totals`);
  }
  if (Number(result.bulkUsageMl) < baseBulk) {
    throw new Error(`${scenario.name}: bulk usage is below body fill`);
  }
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss());
  page.on("console", (message) => {
    if (message.text().includes("[quote-fit]")) console.error(message.text());
  });
  await page.addInitScript((value) => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem("pouch-quotation-draft-v1", value);
  }, JSON.stringify(draftFromCalculation(options, result, input.spec.setupCost)));
  await page.goto("/quote", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((expected) => {
    return (document.querySelector('[data-testid="filling-spec-summary"]')?.textContent?.includes(expected) ?? false)
      || Boolean(document.querySelector('[data-testid="room-summary"]'));
  }, `${result.totalFillMlPerPouch}g/枚`, { timeout: 10000 });
  await page.waitForSelector(".price-card", { timeout: 10000 });
  await page.waitForFunction(() => Boolean(document.querySelector(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale")), undefined, { timeout: 10000 });
  const fitScale = Number(await page.evaluate(() => document.querySelector(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale")));
  console.error(scenario.name, "fitScale", fitScale);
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
