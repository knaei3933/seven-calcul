// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { calculatePouchCost } from "@/lib/calculation";
import { defaultParameters } from "@/lib/constants";
import { defaultGravureRollParameters } from "@/lib/gravure-roll";
import { buildQuotationDraft, type QuotationDraft } from "@/lib/quotation-draft";
import type { CalculationInput, CostResult } from "@/lib/calculation";
import { D } from "@/lib/decimal";
import { calculateAutomaticQuotation } from "@/lib/quotation-pricing";
import { quotationRevisionPayload } from "@/lib/quotation-history";
import type { QuotationRecord } from "@/lib/quotation-shared";
import type { PouchSpec } from "@/lib/types";

const databaseDirectory = await mkdtemp(join(tmpdir(), "quotation-provenance-test-"));
const saleManagerEmail = "digital-approval@kanei-trade.co.jp";
process.env.POUCH_QUOTATION_DB = join(databaseDirectory, "quotations.db");
process.env.MASTER_ADMIN_EMAILS = saleManagerEmail;
process.env.ADMIN_EMAIL = "admin@provenance.test";
process.env.ADMIN_PASSWORD = "admin-provenance-password";
process.env.ADMIN_NAME = "Provenance Admin";
const { POST } = await import("@/app/api/quotations/route");
const { POST: calculatePost } = await import("@/app/api/calculate/route");
const { POST: saleApprovalPost } = await import("@/app/api/quotations/sale-price-approval/route");
const { upsertFilmPrice } = await import("@/lib/film-price-store");
const { getQuotationByNumber, saveIssuedQuotation, saveQuotation } = await import("@/lib/quotation-store");
const { createSession } = await import("@/lib/auth-store");
const { createUser } = await import("@/lib/auth-store");

const author = await createUser({
  email: "author@727.co.jp",
  name: "Provenance Author",
  password: "author-provenance-password",
  role: "user",
});
const authorSession = await createSession(author.id);

afterAll(async () => {
  await rm(databaseDirectory, { recursive: true, force: true });
});

const spec: PouchSpec = {
  sizeKey: "tube-50x90",
  fillMlPerChamber: "3",
  connectedChambers: 1,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 4,
  bulkUnitPrice: "0",
  skuCount: 1,
};
const baseInput = {
  spec,
  quantity: "50000",
  printingMethod: "digital" as const,
  parameters: defaultParameters,
  gravureParameters: defaultGravureRollParameters(),
  targetMargins: ["0.3", "0.35", "0.4"],
  recommendationMode: true,
};
const originalRequest: CalculationInput = {
  ...baseInput,
  selectedCandidateId: "",
  selectedCandidateTargetMargins: baseInput.targetMargins,
};
const originalResult = calculatePouchCost(originalRequest);
// L2 잔여: 용량 부족(500m) D 계획을 고정한다 — 이 테스트들은 500m 대 역의 승인·거절 흐름을 검증한다.
const candidate = originalResult.recommendationCandidates!.find((item) => (
  item.route === "D" && D(item.capacityQuantity).lt(D(item.adjustedQuantity))
))!;
const selectedRequest: CalculationInput = {
  ...baseInput,
  selectedCandidateId: candidate.id,
  selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
};
const selectedResult = calculatePouchCost(selectedRequest);

const gravureSpec: PouchSpec = {
  sizeKey: "tube-35x80",
  fillMlPerChamber: "10",
  connectedChambers: 1,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 2,
  bulkUnitPrice: "0",
  skuCount: 2,
  skuQuantities: ["79800", "53200"],
  skuNames: ["Serum", "Emulsion"],
  skuFillMlPerChamber: ["10", "30"],
  skuColorCounts: ["2", "4"],
};
const gravureRequest: CalculationInput = {
  spec: gravureSpec,
  quantity: "133000",
  printingMethod: "gravure",
  parameters: defaultParameters,
  gravureParameters: defaultGravureRollParameters(),
  targetMargins: ["0.2", "0.25", "0.3"],
  recommendationMode: true,
  selectedCandidateId: "",
  selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
};
const gravureResult = calculatePouchCost(gravureRequest);
const gravureTotalQuantity = D(gravureRequest.quantity);
const gravureSkuOrderLengths = gravureSpec.skuQuantities!.map((quantity) => (
  D(gravureResult.film.orderLengthM).times(D(quantity).div(gravureTotalQuantity)).toString()
));
const gravureDraft = buildQuotationDraft(gravureResult, {
  quotationNumber: "",
  sourceHash: gravureResult.audit.resultJsonSha256,
  resultHash: gravureResult.audit.resultJsonSha256,
  widthMm: "35",
  lengthMm: "80",
  connected: "1",
  skuNames: ["Serum", "Emulsion"],
  targetMargin: "0.3",
  printingMethod: gravureResult.printingMethod,
  filmComposition: "PET12+AL7+PET12+LLDPE50",
  webWidthMm: 999,
  lanes: 4,
  pitchMm: "86",
  pitchAddMm: "6",
  prodMultiplier: 1,
  colorCount: 6,
  skus: gravureSpec.skuQuantities!.map((quantity, index) => ({
    name: index === 0 ? "Serum" : "Emulsion",
    quantity,
    fillMl: gravureSpec.skuFillMlPerChamber![index],
    colorCount: gravureSpec.skuColorCounts![index],
    orderLengthM: gravureSkuOrderLengths[index],
    webWidthMm: 888,
  })),
  parameters: defaultParameters,
  lossRate: defaultParameters.lossRate,
  bulkUnitPrice: "0",
  gravureParameters: defaultGravureRollParameters(),
  calculationRequest: gravureRequest,
});

function draftFor(result: CostResult, request: CalculationInput, targetMargin = "0.3"): QuotationDraft {
  return buildQuotationDraft(result, {
    quotationNumber: "",
    sourceHash: result.audit.resultJsonSha256,
    resultHash: result.audit.resultJsonSha256,
    widthMm: "50",
    lengthMm: "90",
    connected: String(result.connectedChambers),
    skuNames: ["Provenance"],
    targetMargin,
    printingMethod: result.printingMethod,
    filmComposition: "PET12+AL7+PET12+LLDPE50",
    webWidthMm: 999,
    lanes: 4,
    pitchMm: "98",
    pitchAddMm: "8",
    prodMultiplier: 1,
    colorCount: 4,
    skus: [{
      name: "Provenance",
      quantity: result.quantity,
      fillMl: "3",
      colorCount: "4",
      webWidthMm: 888,
    }],
    parameters: defaultParameters,
    lossRate: defaultParameters.lossRate,
    bulkUnitPrice: "0",
    gravureParameters: defaultGravureRollParameters(),
    calculationRequest: request,
  });
}

const selectedDraft = draftFor(selectedResult, selectedRequest);

function quotationBody(
  quotationNumber: string,
  draft: QuotationDraft = selectedDraft,
  result: CostResult = selectedResult,
) {
  const quote = calculateAutomaticQuotation(result, draft.targetMargin, "10")!;
  return {
    quotationNumber,
    status: "draft" as const,
    issueDate: "2026-09-15",
    validUntil: "2026-10-15",
    customerName: "プロビナンス株式会社",
    customerContact: "担当者",
    productName: "プロビナンス",
    sizeSummary: draft.sizeSummary,
    quantity: draft.quantity,
    fillingCostPerPiece: draft.fillingCostPerPiece,
    filmCostPerPiece: draft.filmCostPerPiece,
    filmMeterPrice: draft.filmMeterPrice,
    filmOrderLengthM: draft.filmOrderLengthM,
    calculationFilmTotal: draft.calculationFilmTotal,
    targetMargin: draft.targetMargin,
    taxRatePercent: "10",
    pricePerPiece: quote.display.pricePerPiece,
    subtotal: quote.display.subtotal,
    tax: quote.display.tax,
    grandTotal: quote.display.grandTotal,
    deliveryDate: "別途相談",
    paymentTerms: "別途相談",
    notes: "provenance",
    calculationVersion: "simulator-linked",
    resultHash: result.audit.resultJsonSha256,
    payload: {
      customerPostalCode: "577-0051",
      customerTelephone: "06-1234-5678",
      customerAddress: "大阪府柏原市テスト1-1",
      customerEmail: "customer@provenance.test",
      printingMethod: draft.printingMethod,
      quantity: draft.quantity,
      filmOrderLengthM: draft.filmOrderLengthM,
      calculationFilmTotal: draft.calculationFilmTotal,
      calculationRequest: draft.calculationRequest,
      digitalFilmPriceApproval: draft.digitalFilmPriceApproval,
      purchaseOrder: draft.purchaseOrder,
      calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
      resultHash: result.audit.resultJsonSha256,
      fillingUnitDisplay: quote.display.fillingUnit,
      fillingAmountDisplay: quote.display.fillingAmount,
      bulkUnitDisplay: quote.display.bulkUnit,
      bulkAmountDisplay: quote.display.bulkAmount,
      setupUnitDisplay: quote.display.setupUnit,
      setupAmountDisplay: quote.display.setupAmount,
      setupQuantity: quote.setupQuantity.toString(),
      copperUnitDisplay: quote.display.copperColorUnit,
      copperColorCount: quote.display.copperColorCount,
      copperAmountDisplay: quote.display.copperAmount,
      customUnitDisplay: quote.display.customUnit,
      customAmountDisplay: quote.display.customAmount,
      customQuantity: quote.display.customQuantity,
      filmUnitDisplay: quote.display.filmUnit,
      filmPouchUnitDisplay: quote.display.filmPouchUnit,
      filmAmountDisplay: quote.display.filmAmount,
      adjustmentDisplay: quote.display.adjustment,
      pricePerPieceDisplay: quote.display.pricePerPiece,
      subtotalDisplay: quote.display.subtotal,
      taxDisplay: quote.display.tax,
      grandTotalDisplay: quote.display.grandTotal,
    },
  };
}

function issuanceRequest(body: unknown, token = authorSession.token): Request {
  const formData = new FormData();
  formData.set("payload", JSON.stringify(body));
  formData.set("pdf", new Blob([new TextEncoder().encode("%PDF-atomic")], { type: "application/pdf" }), "quotation.pdf");
  return new Request("http://localhost/api/quotations", {
    method: "POST",
    body: formData,
    headers: { cookie: `pouch_session=${token}` },
  });
}

async function post(body: unknown, token = authorSession.token): Promise<Response> {
  return POST(issuanceRequest(body, token));
}

async function calculate(request: CalculationInput, token = authorSession.token): Promise<CostResult> {
  const response = await calculatePost(new Request("http://localhost/api/calculate", {
    method: "POST",
    headers: { cookie: `pouch_session=${token}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  }));
  expect(response.status).toBe(200);
  return (await response.json()).result;
}

describe("quotation issuance with digital film master prices", () => {
  const masterPrices = { "500": "380", "1000": "330", "1500": "300" };
  const saleManager = async () => {
    const admin = await createUser({
      email: saleManagerEmail, password: "local-test-password", name: "Digital Approval", role: "admin",
    });
    return { admin, token: (await createSession(admin.id)).token };
  };
  let manager: Awaited<ReturnType<typeof saleManager>>;

  beforeAll(async () => {
    for (const [tier, unitPriceYenPerM] of Object.entries(masterPrices)) {
      await upsertFilmPrice({ band: "lte570", tier, unitPriceYenPerM, effectiveFrom: "2020-01-01", memo: "" }, author.name);
    }
    manager = await saleManager();
  });

  async function saleFixture(quotationNumber: string, editedSubtotal: string | null = "600000") {
    const { filmUnitPrices: _masterPrices, ...parameters } = defaultParameters;
    const request = { ...selectedRequest, parameters };
    const result = await calculate(request);
    const body = quotationBody(quotationNumber, draftFor(result, request), result);
    const fillingAmount = "345283.1";
    const lineTotal = D(fillingAmount).plus(body.payload.filmAmountDisplay);
    const subtotal = editedSubtotal ?? lineTotal.toString();
    const totals = {
      pricePerPiece: lineTotal.div(body.quantity).toString(),
      subtotal,
      tax: D(subtotal).times("0.1").toDecimalPlaces(0).toString(),
      grandTotal: D(subtotal).plus(D(subtotal).times("0.1").toDecimalPlaces(0)).toString(),
    };
    const payload = {
      ...body.payload,
      fillingUnitDisplay: D(fillingAmount).div(body.quantity).toString(),
      fillingAmountDisplay: fillingAmount,
      adjustmentDisplay: D(subtotal).minus(lineTotal).toString(),
      pricePerPieceDisplay: totals.pricePerPiece,
      subtotalDisplay: totals.subtotal,
      taxDisplay: totals.tax,
      grandTotalDisplay: totals.grandTotal,
    };
    return { automatic: body, edited: { ...body, ...totals, payload }, bulkUsageMl: result.bulkUsageMl };
  }

  function approveSale(
    { edited, bulkUsageMl }: Awaited<ReturnType<typeof saleFixture>>,
    token = manager.token,
  ) {
    return saleApprovalPost(new Request("http://localhost/api/quotations/sale-price-approval", {
      method: "POST",
      headers: { cookie: `pouch_session=${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...edited, bulkUsageMl }),
    }));
  }

  it("issues the administrator-approved subtotal including the signed adjustment and rounded tax", async () => {
    const fixture = await saleFixture("S7-DIGITAL-SUBTOTAL-EDIT", "600005");
    expect((await approveSale(fixture, authorSession.token)).status).toBe(403);
    const approvalResponse = await approveSale(fixture);
    expect(approvalResponse.status).toBe(200);
    const { approval } = await approvalResponse.json();
    const response = await post({
      ...fixture.edited,
      payload: { ...fixture.edited.payload, digitalSalePriceApproval: approval },
    }, manager.token);
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({ record: {
      subtotal: "600005", tax: "60001", grandTotal: "660006",
      payload: {
        adjustmentDisplay: fixture.edited.payload.adjustmentDisplay,
        digitalSalePricing: { approvedBy: manager.admin.id },
      },
    } });
  });

  it.each(["600000", "600005"])("issues a Seven member's adjusted subtotal %s under the issuer's own approval", async (editedSubtotal) => {
    const fixture = await saleFixture(`S7-SELF-SALE-SUBTOTAL-${editedSubtotal}`, editedSubtotal);
    const response = await post(fixture.edited, authorSession.token);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    const tax = D(editedSubtotal).times("0.1").toDecimalPlaces(0).toString();
    expect(body).toMatchObject({ record: {
      pricePerPiece: fixture.edited.pricePerPiece,
      subtotal: editedSubtotal, tax, grandTotal: D(editedSubtotal).plus(tax).toString(),
      payload: { digitalSalePricing: { approvedBy: author.id, approvedAt: expect.any(String), expiresAt: expect.any(String) } },
    } });
  });

  it("issues a Seven member's below-cost subtotal as its own approval (no master-only cost rule)", async () => {
    const fixture = await saleFixture("S7-SELF-SALE-BELOW-COST", null);
    const lineTotal = D(fixture.edited.payload.fillingAmountDisplay)
      .plus(fixture.edited.payload.filmAmountDisplay)
      .plus(fixture.edited.payload.setupAmountDisplay)
      .plus(fixture.edited.payload.bulkAmountDisplay)
      .plus(fixture.edited.payload.copperAmountDisplay)
      .plus(fixture.edited.payload.customAmountDisplay);
    const subtotal = "1000";
    const tax = D(subtotal).times("0.1").toDecimalPlaces(0).toString();
    const edited = {
      ...fixture.edited,
      pricePerPiece: D(subtotal).div(fixture.edited.quantity).toString(),
      subtotal, tax, grandTotal: D(subtotal).plus(tax).toString(),
      payload: {
        ...fixture.edited.payload,
        adjustmentDisplay: D(subtotal).minus(lineTotal).toString(),
        pricePerPieceDisplay: D(subtotal).div(fixture.edited.quantity).toString(),
        subtotalDisplay: subtotal, taxDisplay: tax, grandTotalDisplay: D(subtotal).plus(tax).toString(),
      },
    };
    const response = await post(edited, authorSession.token);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body).toMatchObject({ record: {
      payload: { digitalSalePricing: { approvedBy: author.id } },
    } });
  });

  it("explains that revising an expired original cannot extend its validity", async () => {
    const fixture = await saleFixture("S7-EXPIRED-REVISION-SOURCE", "600000");
    const { record: expired } = await saveIssuedQuotation(
      { ...fixture.edited, validUntil: "2000-01-01" },
      author.id, author.role, Buffer.from("%PDF-atomic"), "expired.pdf", null,
    );
    const revision = await saleFixture("S7-EXPIRED-REVISION-R", "610000");
    const response = await post({
      ...revision.edited,
      validUntil: "2099-10-15",
      payload: { ...revision.edited.payload, revisionOf: expired.quotationNumber },
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "digital_sale_price_approval_required",
      message: "有効期限が切れた見積の改訂では有効期限を延長できません。新しい見積として作成してください。",
    });
    expect(await getQuotationByNumber("S7-EXPIRED-REVISION-R")).toBeNull();
  });

  it.each(["600000", null])("names the tax as the cause when only the consumption tax differs (subtotal %s)", async (subtotal) => {
    const fixture = await saleFixture(`S7-TAX-CAUSE-${subtotal}`, subtotal);
    const source = subtotal === null ? fixture.automatic : fixture.edited;
    const tax = String(Number(source.tax) - 1);
    const grandTotal = String(Number(source.subtotal) + Number(tax));
    const wrongTax = { ...source, tax, grandTotal, payload: { ...source.payload, taxDisplay: tax, grandTotalDisplay: grandTotal } };
    const response = await post(wrongTax);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "digital_sales_tax_mismatch",
      message: "消費税額が税率計算（10%）と一致しません。",
    });
    const approval = await approveSale({ ...fixture, edited: wrongTax });
    expect(approval.status).toBe(400);
    await expect(approval.json()).resolves.toMatchObject({ message: "消費税額が税率計算（10%）と一致しません。" });
  });

  it("recomputes the stored profit audit on the server instead of trusting the client", async () => {
    const fixture = await saleFixture("S7-SERVER-PROFIT-AUDIT", "600000");
    const response = await post({
      ...fixture.edited,
      payload: {
        ...fixture.edited.payload,
        profitAudit: { profitMarginPercent: "99", totalProfit: "999999", totalCostPerPiece: "0" },
      },
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    const audit = body.record.payload.profitAudit;
    const { filmUnitPrices: _masterPrices, ...parameters } = defaultParameters;
    const result = await calculate({ ...selectedRequest, parameters });
    const c = result.costPerPieceComponents;
    const qty = D(result.quantity);
    const cost = D(c.variableProcessing).plus(c.fixedLot).plus(c.bulk).plus(c.film)
      .plus(D(result.setupCostUnit).times(result.setupQuantity).div(qty))
      .plus(D(result.customCharge).div(qty));
    const price = D("600000").div(qty);
    expect(audit.totalCostPerPiece).toBe(cost.toString());
    expect(audit.proposedPricePerPiece).toBe(price.toString());
    expect(audit.profitPerPiece).toBe(price.minus(cost).toString());
    expect(audit.profitMarginPercent).toBe(price.minus(cost).div(price).times(100).toString());
    expect(audit.totalRevenue).toBe("600000");
    expect(audit.totalProfit).toBe(D("600000").minus(cost.times(qty)).toString());
  });

  it("explains to a non-member issuer why the manual sale is refused and what to do", async () => {
    const fixture = await saleFixture("S7-SELF-SALE-FORBIDDEN", "600000");
    const outsider = await createUser({
      email: "outside-issuer@kanei-trade.co.jp", password: "local-test-password", name: "Outside Issuer", role: "admin",
    });
    const outsiderSession = await createSession(outsider.id);
    const response = await post(fixture.edited, outsiderSession.token);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("digital_sale_price_approval_required");
    expect(body.message).toContain("所属会社の担当者");
    expect(body.message).toContain("自動計算");
    expect(body.message).not.toContain("もう一度発行してください");
  });

  it("rejects a forged sale approval from a non-member issuer", async () => {
    const fixture = await saleFixture("S7-SELF-SALE-FORGED", "600000");
    const outsider = await createUser({
      email: "forging-issuer@kanei-trade.co.jp", password: "local-test-password", name: "Forging Issuer", role: "admin",
    });
    const outsiderSession = await createSession(outsider.id);
    const forged = "1750000000000.1750000900000." + "a".repeat(64);
    const response = await post({
      ...fixture.edited,
      payload: { ...fixture.edited.payload, digitalSalePriceApproval: forged },
    }, outsiderSession.token);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "digital_sale_price_approval_required" });
  });

  it.each(["ec0eec3", "pre-ec0eec3"])("approves and reissues the unchanged archived %s tax", async (format) => {
    const fixture = await saleFixture(`S7-SALE-${format}-ORIGINAL`);
    const edited = fixture.edited;
    const totals = { subtotal: "600000", tax: "60001", grandTotal: "660001" };
    const original = {
      ...edited,
      ...totals,
      validUntil: "2099-10-15",
      payload: { ...edited.payload, taxDisplay: totals.tax, grandTotalDisplay: totals.grandTotal },
    };
    if (format === "pre-ec0eec3") {
      const { filmUnitPrices: _missing, ...parameters } = original.payload.calculationRequest!.parameters!;
      original.payload.calculationRequest = { ...original.payload.calculationRequest!, parameters };
    }
    await saveIssuedQuotation(original, manager.admin.id, manager.admin.role, Buffer.from("%PDF-atomic"), "legacy.pdf", null);

    const revision = {
      ...original,
      quotationNumber: `S7-SALE-${format}-REVISION`,
      payload: { ...original.payload, revisionOf: original.quotationNumber },
    };
    const approve = (body: typeof revision, revisionOf: string | undefined, token = manager.token) => {
      const requested = { ...body, revisionOf };
      return approveSale({ ...fixture, edited: requested }, token);
    };
    expect((await approve(revision, undefined)).status).toBe(400);
    expect((await approve(revision, "S7-SALE-NOT-ISSUED")).status).toBe(400);
    expect((await approve(revision, original.quotationNumber, authorSession.token)).status).toBe(403);
    expect((await approve({
      ...revision, tax: "60002", grandTotal: "660002",
      payload: { ...revision.payload, taxDisplay: "60002", grandTotalDisplay: "660002" },
    }, original.quotationNumber)).status).toBe(400);

    const approved = await approve(revision, original.quotationNumber);
    expect(approved.status).toBe(200);
    const { approval } = await approved.json();
    const issued = await post({
      ...revision, payload: { ...revision.payload, digitalSalePriceApproval: approval },
    }, manager.token);
    expect(issued.status).toBe(201);
    await expect(issued.json()).resolves.toMatchObject({ record: {
      ...totals,
      pricePerPiece: original.pricePerPiece,
      payload: {
        adjustmentDisplay: original.payload.adjustmentDisplay,
        fillingAmountDisplay: original.payload.fillingAmountDisplay,
        revisionOf: original.quotationNumber,
        digitalSalePricing: { approvedBy: manager.admin.id },
      },
    } });
  });

  it.each(["Seven legacy", "Seven pre-ec0eec3", "Kanei legacy", "Kanei current"] as const)(
    "reissues the exact %s sale as Seven without a fresh approval",
    async (source) => {
      const number = `S7-EXACT-SALE-${source.replace(" ", "-").toUpperCase()}`;
      const fixture = await saleFixture(number, "600005");
      const edited = { ...fixture.edited, validUntil: "2099-10-15" };
      let original: QuotationRecord;
      if (source === "Kanei current") {
        const approved = await approveSale({ ...fixture, edited });
        expect(approved.status).toBe(200);
        const { approval } = await approved.json();
        const created = await post({ ...edited, payload: { ...edited.payload, digitalSalePriceApproval: approval } }, manager.token);
        expect(created.status).toBe(201);
        original = (await created.json()).record;
      } else {
        const creator = source.startsWith("Seven") ? author : manager.admin;
        // The old gross editor could preserve a different tax and a slightly rounded unit price.
        const archived = {
          ...edited, tax: "60000", grandTotal: "660005",
          payload: { ...edited.payload, taxDisplay: "60000", grandTotalDisplay: "660005", fillingUnitDisplay: "6.9057" },
        };
        if (source === "Seven pre-ec0eec3") {
          const request = archived.payload.calculationRequest!;
          const { filmUnitPrices: _missing, ...parameters } = request.parameters!;
          archived.payload.calculationRequest = { ...request, parameters };
        }
        original = (await saveIssuedQuotation(archived, creator.id, creator.role, Buffer.from("%PDF-atomic"), "legacy.pdf", null)).record;
      }
      const revision = { ...original, quotationNumber: `${number}-R`, payload: quotationRevisionPayload(original) };
      const response = await post(revision);
      const body = await response.json();
      expect(response.status, body.error).toBe(201);
      expect(body.record).toMatchObject({
        pricePerPiece: original.pricePerPiece, subtotal: original.subtotal,
        tax: original.tax, grandTotal: original.grandTotal, validUntil: original.validUntil,
        payload: {
          revisionOf: number,
          fillingUnitDisplay: original.payload.fillingUnitDisplay,
          fillingAmountDisplay: original.payload.fillingAmountDisplay,
          filmAmountDisplay: original.payload.filmAmountDisplay,
          adjustmentDisplay: original.payload.adjustmentDisplay,
          digitalSalePricing: { source: "issued_quote", quotationNumber: number },
        },
      });
      expect(body.record.payload.digitalSalePricing).not.toHaveProperty("approvedBy");
    },
  );

  it("keeps the original sale exception scoped to issued owner-company records and unchanged amounts and validity", async () => {
    const fixture = await saleFixture("S7-EXACT-SALE-BOUNDARIES");
    const source = { ...fixture.edited, validUntil: "2099-10-15" };
    const original = (await saveIssuedQuotation(source, author.id, author.role, Buffer.from("%PDF-atomic"), "legacy.pdf", null)).record;
    const draft = await saveQuotation({ ...source, quotationNumber: `${source.quotationNumber}-DRAFT` }, author.id);
    const { record: expired } = await saveIssuedQuotation({
      ...source, quotationNumber: `${source.quotationNumber}-EXPIRED`, validUntil: "2000-01-01",
    }, author.id, author.role, Buffer.from("%PDF-atomic"), "expired.pdf", null);
    const unrelated = await createUser({ email: "out-of-scope@kanei-trade.co.jp", password: "local-test-password", name: "Outside owner", role: "admin" });
    const unrelatedSession = await createSession(unrelated.id);
    const number = `${source.quotationNumber}-R`;
    const revision = { ...original, quotationNumber: number, payload: quotationRevisionPayload(original) };
    const changedLine = { ...revision.payload, filmAmountDisplay: "1" };
    const forLoop = [revision, { ...revision, payload: { ...revision.payload, revisionOf: draft.quotationNumber } },
      { ...revision, validUntil: expired.validUntil, payload: { ...revision.payload, revisionOf: expired.quotationNumber } },
      { ...revision, validUntil: "2099-10-16" }, { ...revision, issueDate: "2099-10-16 09:00:00" },
      { ...revision, payload: changedLine }] as const;
    for (const [index, request] of forLoop.entries()) {
      const token = index === 0 ? unrelatedSession.token : authorSession.token;
      const response = await post(request, token);
      expect(response.status).toBe(409);
      expect(await getQuotationByNumber(number)).toBeNull();
    }
    expect((await post({ ...revision, validUntil: "2099-10-14" })).status).toBe(201);
  });

  it("self-approves an owner-company margin change that revises its own issued original", async () => {
    const fixture = await saleFixture("S7-SELF-SALE-REVISION", "600000");
    const original = (await saveIssuedQuotation({ ...fixture.edited, validUntil: "2099-10-15" },
      author.id, author.role, Buffer.from("%PDF-atomic"), "legacy.pdf", null)).record;
    const revision = { ...original, quotationNumber: "S7-SELF-SALE-REVISION-R", targetMargin: "0.25",
      payload: { ...quotationRevisionPayload(original), targetMargin: "0.25" } };
    const response = await post(revision);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body).toMatchObject({ record: {
      targetMargin: "0.25", subtotal: original.subtotal,
      payload: { revisionOf: original.quotationNumber, digitalSalePricing: { approvedBy: author.id } },
    } });
  });

  it.each(["quantity", "filmOrderLengthM"] as const)("rejects an approval calculated with a different %s from the stored calculation", async (field) => {
    const fixture = await saleFixture(`S7-DIGITAL-SALE-BASIS-${field}`);
    const { edited } = fixture;
    const half = (value: string) => D(value).div(2).toString();
    const payload = {
      ...edited.payload,
      ...(field === "quantity" ? {
        fillingUnitDisplay: half(edited.payload.fillingUnitDisplay),
        filmPouchUnitDisplay: half(edited.payload.filmPouchUnitDisplay),
        pricePerPieceDisplay: half(edited.pricePerPiece),
      } : { filmUnitDisplay: half(edited.payload.filmUnitDisplay) }),
    };
    const differentBasis = {
      ...edited,
      [field]: D(edited[field]).times(2).toString(),
      pricePerPiece: payload.pricePerPieceDisplay,
      payload,
    };
    const approvalResponse = await approveSale({ ...fixture, edited: differentBasis });
    expect(approvalResponse.status).toBe(200);
    const { approval } = await approvalResponse.json();
    const response = await post({
      ...differentBasis,
      payload: { ...payload, digitalSalePriceApproval: approval },
    }, manager.token);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "digital_sales_amount_mismatch" });
  });

  it("declines an inconsistent subtotal or line at approval time", async () => {
    const fixture = await saleFixture("S7-DIGITAL-INCONSISTENT-SALE");
    for (const payload of [
      { ...fixture.edited.payload, adjustmentDisplay: "-" },
      { ...fixture.edited.payload, setupUnitDisplay: "100" },
    ]) {
      const response = await approveSale({ ...fixture, edited: { ...fixture.edited, payload } });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_sale_price_approval" });
    }
  });

  it("replaces a stale client approval with the issuer's fresh server approval", async () => {
    const fixture = await saleFixture("S7-DIGITAL-APPROVAL-EXPIRY", null);
    const now = new Date();
    try {
      vi.setSystemTime(now);
      const response = await approveSale(fixture);
      expect(response.status).toBe(200);
      const { approval } = await response.json();
      vi.setSystemTime(new Date(now.getTime() + 15 * 60 * 1000));
      const stale = await post({
        ...fixture.edited,
        payload: { ...fixture.edited.payload, digitalSalePriceApproval: approval },
      }, manager.token);
      const staleBody = await stale.json();
      expect(stale.status, JSON.stringify(staleBody)).toBe(201);
      expect(staleBody).toMatchObject({ record: {
        payload: { digitalSalePricing: { approvedBy: manager.admin.id, approvedAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString() } },
      } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("mints a fresh approval bound to the submitted lines even when a stale approval mismatches", async () => {
    const fixture = await saleFixture("S7-DIGITAL-APPROVAL-LINES", null);
    const response = await approveSale(fixture);
    expect(response.status).toBe(200);
    const { approval } = await response.json();
    const lowerFilling = D(fixture.edited.payload.fillingAmountDisplay).minus(100);
    const relined = await post({
      ...fixture.edited,
      payload: {
        ...fixture.edited.payload,
        fillingAmountDisplay: lowerFilling.toString(),
        fillingUnitDisplay: lowerFilling.div(fixture.edited.quantity).toString(),
        setupAmountDisplay: "100",
        setupUnitDisplay: "100",
        digitalSalePriceApproval: approval,
      },
    }, manager.token);
    const body = await relined.json();
    expect(relined.status, JSON.stringify(body)).toBe(201);
    expect(body).toMatchObject({ record: {
      subtotal: fixture.edited.subtotal, tax: fixture.edited.tax, grandTotal: fixture.edited.grandTotal,
      payload: {
        fillingAmountDisplay: lowerFilling.toString(), setupAmountDisplay: "100",
        digitalSalePricing: { approvedBy: manager.admin.id },
      },
    } });
  });

  it.each([
    ["bulkUnitDisplay", 409], ["bulkAmountDisplay", 409], ["setupUnitDisplay", 409], ["setupAmountDisplay", 409],
    ["setupQuantity", 201], ["copperUnitDisplay", 409], ["copperAmountDisplay", 409], ["copperColorCount", 201],
    ["customUnitDisplay", 409], ["customAmountDisplay", 409], ["customQuantity", 201], ["adjustmentDisplay", 409],
  ] as const)("checks automatic digital sale field %s", async (field, expectedStatus) => {
    const { automatic } = await saleFixture(`S7-DIGITAL-SALE-${field}`);
    const tampered = D(field === "adjustmentDisplay" ? 0 : automatic.payload[field]).plus(1).toString();
    const response = await post({ ...automatic, payload: { ...automatic.payload, [field]: tampered } });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(expectedStatus);
    if (expectedStatus === 409) {
      expect(body).toMatchObject({ fields: expect.arrayContaining([field]) });
    } else {
      // 합산 규칙이 유지되는 0 금액 라인 수량 변경은 소속 발행자 자체 승인으로 발행된다.
      expect(body).toMatchObject({ record: { payload: { [field]: tampered, digitalSalePricing: { approvedBy: author.id } } } });
    }
  });

  it("discards submitted sale approval audit fields on automatic issuance", async () => {
    const { automatic } = await saleFixture("S7-DIGITAL-CLIENT-AUDIT");
    const response = await post({
      ...automatic,
      payload: {
        ...automatic.payload,
        digitalSalePricing: { approvedBy: 9999, approvedAt: "2021-01-01T00:00:00.000Z" },
        digitalSalePriceApproval: "not-an-approval",
        digitalFilmPricing: { source: "manual", approvedBy: 9999 },
      },
    });
    expect(response.status).toBe(201);
    const { record } = await response.json();
    expect(record.payload).not.toHaveProperty("digitalSalePricing");
    expect(record.payload).not.toHaveProperty("digitalSalePriceApproval");
    expect(record.payload.digitalFilmPricing).toMatchObject({ source: "master" });
    expect(record.payload.digitalFilmPricing).not.toHaveProperty("approvedBy");
  });

  afterAll(async () => {
    for (const [tier, unitPriceYenPerM] of Object.entries(defaultParameters.filmUnitPrices.lte570)) {
      await upsertFilmPrice({ band: "lte570", tier, unitPriceYenPerM, effectiveFrom: "2020-01-01", memo: "" }, author.name);
    }
  });

  it.each([
    { chambers: 1, margin: "0.3", useCandidate: true },
    { chambers: 1, margin: "0.35", useCandidate: true },
    { chambers: 2, margin: "0.3", useCandidate: true },
    { chambers: 2, margin: "0.35", useCandidate: true },
    { chambers: 2, margin: "0.35", useCandidate: false },
  ] as const)("issues $chambers chambers at margin $margin (D plan: $useCandidate)", async ({ chambers, margin, useCandidate }) => {
    const { filmUnitPrices: _masterPrices, ...parameters } = defaultParameters;
    const request: CalculationInput = {
      ...originalRequest,
      spec: { ...spec, connectedChambers: chambers },
      parameters,
      selectedCandidateTargetMargins: ["0.25", "0.3", "0.35", "0.4"],
    };
    const original = await calculate(request);
    const selected = original.recommendationCandidates?.find(({ route }) => route === "D");
    expect(selected).toBeDefined();
    const issueRequest = useCandidate ? { ...request, selectedCandidateId: selected!.id } : request;
    const result = useCandidate ? await calculate(issueRequest) : original;
    const fallbackResult = calculatePouchCost(issueRequest);
    expect(result.film.filmTotal).not.toBe(fallbackResult.film.filmTotal);
    expect(result.audit.resultJsonSha256).not.toBe(fallbackResult.audit.resultJsonSha256);
    const draft = draftFor(result, issueRequest, margin);
    const response = await post(quotationBody(`S7-DIGITAL-MASTER-${chambers}-${margin}-${useCandidate}`, draft, result));
    const body = await response.json();
    expect(response.status, `${body.error ?? ""} (film totals ${result.film.filmTotal} / ${fallbackResult.film.filmTotal})`).toBe(201);
    expect(body.pdf.saved).toBe(true);
    expect(body.record.resultHash).toBe(result.audit.resultJsonSha256);
    expect(body.record.targetMargin).toBe(margin);
    expect(body.record.payload.calculationRequest.parameters.filmUnitPrices.lte570).toEqual(masterPrices);
  });

  it("rejects a digital preview that uses a non-master price without an approval", async () => {
    const request = {
      ...selectedRequest,
      parameters: { filmUnitPrices: { ...defaultParameters.filmUnitPrices, lte570: { ...masterPrices, "500": "382" } } },
    };
    const preview = await calculate(request);
    expect(preview.film.unitPrice).toBe("382");
    const response = await post(quotationBody("S7-DIGITAL-UNAPPROVED", draftFor(preview, request), preview));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "digital_film_prices_changed" });
  });

  it("rejects a digital issuance whose displayed price does not match the selected margin", async () => {
    const { filmUnitPrices: _masterPrices, ...parameters } = defaultParameters;
    const request = { ...selectedRequest, parameters };
    const result = await calculate(request);
    const body = quotationBody("S7-DIGITAL-TAMPERED-PRICE", draftFor(result, request), result);
    const tampered = "550000";
    const response = await post({
      ...body,
      pricePerPiece: "11",
      subtotal: tampered,
      tax: "55000",
      grandTotal: "605000",
      payload: {
        ...body.payload,
        pricePerPieceDisplay: "11",
        subtotalDisplay: tampered,
        taxDisplay: "55000",
        grandTotalDisplay: "605000",
      },
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "digital_sales_amount_mismatch",
      fields: expect.arrayContaining(["pricePerPiece", "subtotal", "tax", "grandTotal"]),
    });
  });

  it("binds each sale issuance to its own actor and rejects another actor's approval replay", async () => {
    const fixture = await saleFixture("S7-DIGITAL-SALE-OVERRIDE", null);
    const approvedAt = new Date();
    try {
      vi.setSystemTime(approvedAt);
      const response = await approveSale(fixture);
      expect(response.status).toBe(200);
      const { approval } = await response.json();
      const { edited } = fixture;
      const approved = { ...edited, payload: {
        ...edited.payload,
        digitalSalePriceApproval: approval,
        digitalSalePricing: { approvedBy: 9999, approvedAt: "2021-01-01T00:00:00.000Z" },
      } };
      vi.setSystemTime(new Date(approvedAt.getTime() + 60_000));
      const outsider = await createUser({
        email: "override-outsider@kanei-trade.co.jp", password: "local-test-password", name: "Override Outsider", role: "admin",
      });
      const outsiderSession = await createSession(outsider.id);
      // 발행자 아닌 타인(소속 외)에게는 이 승인을 재사용할 수 없다(발행자 신원 묶임).
      expect((await post(approved, outsiderSession.token)).status).toBe(409);
      // 소속 발행자(작성자)는 서버가 발행 시점에 자기 이름으로 다시 서명해 발행된다.
      const authors = await post(approved);
      const authorsBody = await authors.json();
      expect(authors.status, JSON.stringify(authorsBody)).toBe(201);
      expect(authorsBody.record.payload).not.toHaveProperty("digitalSalePriceApproval");
      expect(authorsBody).toMatchObject({ record: {
        pricePerPiece: edited.pricePerPiece, grandTotal: edited.grandTotal,
        payload: {
          digitalSalePricing: {
            approvedBy: author.id,
            pricePerPiece: edited.pricePerPiece,
            approvedAt: new Date(approvedAt.getTime() + 60_000).toISOString(),
          },
        },
      } });
      // 승인 권한 있는 관리자 본인의 발행은 승인 시각이 그대로 기록된다.
      // (서명은 견적 번호까지 묶여 다른 견적 번호로의 재사용은 거부된다.)
      const managerFixture = await saleFixture("S7-DIGITAL-SALE-OVERRIDE-MGR", null);
      vi.setSystemTime(new Date(approvedAt.getTime() + 30_000));
      const managerApprovalResponse = await approveSale(managerFixture);
      expect(managerApprovalResponse.status).toBe(200);
      const { approval: managerApproval } = await managerApprovalResponse.json();
      vi.setSystemTime(new Date(approvedAt.getTime() + 45_000));
      const managerApproved = { ...managerFixture.edited, payload: {
        ...managerFixture.edited.payload, digitalSalePriceApproval: managerApproval,
      } };
      const issued = await post(managerApproved, manager.token);
      const issuedBody = await issued.json();
      expect(issued.status, JSON.stringify(issuedBody)).toBe(201);
      expect(issuedBody.record.payload).not.toHaveProperty("digitalSalePriceApproval");
      expect(issuedBody).toMatchObject({ record: {
        pricePerPiece: managerFixture.edited.pricePerPiece,
        grandTotal: managerFixture.edited.grandTotal,
        payload: {
          digitalSalePricing: {
            approvedBy: manager.admin.id,
            approvedAt: new Date(approvedAt.getTime() + 30_000).toISOString(),
            expiresAt: new Date(approvedAt.getTime() + 30_000 + 15 * 60 * 1000).toISOString(),
          },
        },
      } });
      // 같은 발행자라도 승인된 견적 번호와 다른 번호로는 그 승인을 못 쓴다(내용 묶임).
      const otherNumber = { ...managerApproved, quotationNumber: "S7-DIGITAL-SALE-OVERRIDE-OTHER" };
      const replay = await post(otherNumber, manager.token);
      const replayBody = await replay.json();
      expect(replay.status, JSON.stringify(replayBody)).toBe(201);
      expect(replayBody).toMatchObject({ record: {
        payload: { digitalSalePricing: {
          approvedBy: manager.admin.id,
          approvedAt: new Date(approvedAt.getTime() + 45_000).toISOString(),
        } },
      } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects digital margins outside the simulator's positive custom range", async () => {
    const { filmUnitPrices: _masterPrices, ...parameters } = defaultParameters;
    const request = { ...selectedRequest, parameters };
    const result = await calculate(request);
    for (const targetMargin of ["0", "1", "1.2"]) {
      const response = await post({
        ...quotationBody("S7-DIGITAL-BAD-MARGIN", draftFor(result, request), result),
        targetMargin,
      });
      expect(response.status, targetMargin).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "target_margin_invalid" });
    }
    const negative = await post({
      ...quotationBody("S7-DIGITAL-BAD-MARGIN", draftFor(result, request), result),
      targetMargin: "-0.3",
    });
    expect(negative.status).toBe(400);
    await expect(negative.json()).resolves.toMatchObject({ error: "invalid_quotation" });
  });

  it("tells already-open drafts to reload when calculation data is missing", async () => {
    const request = { ...selectedRequest, parameters: {} };
    const result = await calculate(request);
    const body = quotationBody("S7-RELOAD-LEGACY", draftFor(result, request), result);
    for (const payload of [
      { ...body.payload, calculationRequest: request },
      { ...body.payload, calculationChecklistSnapshot: null },
    ]) {
      const response = await post({ ...body, payload });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "calculation_provenance_invalid", message: expect.stringContaining("ページを再読み込み"),
      });
    }
  });

  it("issues an administrator-approved manual price and rejects approval from another actor or before a master change", async () => {
    const admin = await createUser({
      email: "film-manager@kanei-trade.co.jp", password: "local-test-password", name: "Film Manager", role: "admin",
    });
    const session = await createSession(admin.id);
    const request = {
      ...selectedRequest,
      parameters: { filmUnitPrices: { ...defaultParameters.filmUnitPrices, lte570: { ...masterPrices, "500": "382" } } },
    };
    const result = await calculate(request, session.token);
    const body = quotationBody("KT-DIGITAL-APPROVED", draftFor(result, request), result);
    expect(body.payload.digitalFilmPriceApproval).toBeDefined();
    expect((await post(body)).status).toBe(409);
    const issued = await post(body, session.token);
    expect(issued.status).toBe(201);
    const { record } = await issued.json();
    expect(record.payload.digitalFilmPriceApproval).toBeUndefined();
    expect(record.payload.digitalFilmPricing).toMatchObject({ source: "manual", approvedBy: admin.id });
    expect(record.filmMeterPrice).toBe("382");

    await upsertFilmPrice({ band: "lte570", tier: "500", unitPriceYenPerM: "405", effectiveFrom: "2020-01-01", memo: "" }, author.name);
    try {
      const response = await post({ ...body, quotationNumber: "KT-DIGITAL-STALE-APPROVAL" }, session.token);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "digital_film_prices_changed" });
    } finally {
      await upsertFilmPrice({ band: "lte570", tier: "500", unitPriceYenPerM: "380", effectiveFrom: "2020-01-01", memo: "" }, author.name);
    }
  });

  it("preserves the original price of an issued quote only through its validity when the master changes", async () => {
    const request = { ...selectedRequest, parameters: {} };
    const result = await calculate(request);
    const original = {
      ...quotationBody("S7-DIGITAL-PREVIOUS-MASTER", draftFor(result, request), result),
      validUntil: "2099-10-15",
    };
    expect((await post(original)).status).toBe(201);
    const expired = { ...original, quotationNumber: "S7-DIGITAL-EXPIRED-MASTER", validUntil: "2001-10-15" };
    expect((await post(expired)).status).toBe(201);
    await upsertFilmPrice({ band: "lte570", tier: "500", unitPriceYenPerM: "405", effectiveFrom: "2020-01-01", memo: "" }, author.name);
    try {
      const revision = { ...original, quotationNumber: "S7-DIGITAL-REVISION" };
      const staleDraft = await post(revision);
      expect(staleDraft.status).toBe(409);
      await expect(staleDraft.json()).resolves.toMatchObject({ error: "digital_film_prices_changed" });
      const payload = { ...revision.payload, revisionOf: original.quotationNumber };
      const extended = await post({ ...revision, validUntil: "2099-10-16", payload });
      expect(extended.status).toBe(409);
      const expiredRevision = await post({ ...revision, validUntil: expired.validUntil, payload: { ...payload, revisionOf: expired.quotationNumber } });
      expect(expiredRevision.status).toBe(409);
      const reissued = await post({ ...revision, payload });
      expect(reissued.status).toBe(201);
      await expect(reissued.json()).resolves.toMatchObject({ record: { filmMeterPrice: "380", validUntil: original.validUntil } });
      expect((await calculate(request)).film.unitPrice).toBe("405");
    } finally {
      await upsertFilmPrice({ band: "lte570", tier: "500", unitPriceYenPerM: "380", effectiveFrom: "2020-01-01", memo: "" }, author.name);
    }
  });

  it("reissues a pre-deployment quotation whose original request omitted the price table", async () => {
    const original = {
      ...quotationBody("S7-LEGACY-DIGITAL-ORIGINAL"),
      validUntil: "2099-10-15",
    };
    const { filmUnitPrices: _missing, ...parameters } = defaultParameters;
    original.payload.calculationRequest = { ...selectedRequest, parameters };
    original.payload.copperColorCount = "0";
    await saveIssuedQuotation(original, author.id, author.role, Buffer.from("%PDF-atomic"), "legacy.pdf", selectedDraft.calculationChecklistSnapshot!);

    const response = await post({
      ...original, quotationNumber: "S7-LEGACY-DIGITAL-REVISION",
      payload: { ...original.payload, revisionOf: original.quotationNumber },
    });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      record: {
        filmMeterPrice: selectedResult.film.unitPrice,
        payload: { digitalFilmPricing: { source: "issued_quote" }, calculationRequest: { parameters: { filmUnitPrices: defaultParameters.filmUnitPrices } } },
      },
    });
  });
});

describe("quotation calculation provenance", () => {
  it("accepts a selected request whose recomputation matches immutable artifacts", async () => {
    const response = await post(quotationBody("S7-PROVENANCE-001"));
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.record.resultHash).toBe(selectedResult.audit.resultJsonSha256);
    expect(payload.record.createdBy.email).toBe(author.email);
    expect(payload.record.updatedBy.email).toBe(author.email);
    expect(JSON.stringify(payload)).not.toContain("password_hash");
    expect(JSON.stringify(payload)).not.toContain(authorSession.token);
  });

  it("accepts the original no-selection request after clearing a selected candidate", async () => {
    const draft = draftFor(originalResult, originalRequest);
    const response = await post(quotationBody("S7-PROVENANCE-CLEAR", draft, originalResult));
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.record.resultHash).toBe(originalResult.audit.resultJsonSha256);
  });

  it("accepts valid simulator provenance without an optional purchase order", async () => {
    const draft = draftFor(originalResult, originalRequest);
    const body = quotationBody(`S7-PROVENANCE-NO-PO-${Date.now()}`, draft, originalResult);
    delete body.payload.purchaseOrder;
    const response = await post(body);
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.record.resultHash).toBe(originalResult.audit.resultJsonSha256);
  });

  it("rejects tampered purchase-order economics and route metadata", async () => {
    for (const tamper of [
      (order: Record<string, unknown>) => { order.filmCostYen = "1"; },
      (order: Record<string, unknown>) => { order.procurementRoute = "K"; },
      (order: Record<string, unknown>) => { order.webWidthsMm = [1, 2]; },
	      (order: Record<string, unknown>) => { order.lossM = "999"; },
	      (order: Record<string, unknown>) => { order.skuOrderLengthsM = ["1", "2"]; },
	      (order: Record<string, unknown>) => {
	        const copper = order.copperPlate as Record<string, unknown> | undefined;
	        if (copper) copper.plateWidthMm = "1";
	      },
	      (order: Record<string, unknown>) => {
	        const copper = order.copperPlate as Record<string, unknown> | undefined;
	        if (copper) copper.diameterMm = 1;
	      },
	      (order: Record<string, unknown>) => {
	        const copper = order.copperPlate as Record<string, unknown> | undefined;
	        if (copper) copper.minimumPriceYen = "1";
	      },
	    ]) {
      const body = quotationBody(`S7-PROVENANCE-PO-${Date.now()}-${Math.random()}`);
      const order = body.payload.purchaseOrder as Record<string, unknown>;
      tamper(order);
      const response = await post(body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
    }

    const checklistBody = quotationBody(`S7-PROVENANCE-CHECKLIST-${Date.now()}-${Math.random()}`);
    const checklist = checklistBody.payload.calculationChecklistSnapshot as { film: { filmBaseCost: string } };
    checklist.film.filmBaseCost = "1";
    const checklistResponse = await post(checklistBody);
	    expect(checklistResponse.status).toBe(400);
	    await expect(checklistResponse.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });

	    const copperChecklistBody = quotationBody(`S7-PROVENANCE-COPPER-${Date.now()}-${Math.random()}`);
	    const copperChecklist = copperChecklistBody.payload.calculationChecklistSnapshot as {
	      gravure?: { copperPlateUnitPriceYen: string };
	    };
	    if (copperChecklist.gravure) copperChecklist.gravure.copperPlateUnitPriceYen = "1";
	    const copperChecklistResponse = await post(copperChecklistBody);
	    expect(copperChecklistResponse.status).toBe(400);
	    await expect(copperChecklistResponse.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
	  });

	  it("rejects a new multi-SKU gravure calculation without a persisted snapshot", async () => {
    const response = await post(quotationBody(`S7-PROVENANCE-GRAVURE-ORIGINAL-${Date.now()}`, gravureDraft, gravureResult));
    expect(response.status).toBe(400);
	    await expect(response.json()).resolves.toMatchObject({ error: "pricing_snapshot_required" });
	  });

	  it("accepts a selected multi-SKU domestic Y request with independent roll lengths", async () => {
	    const ySpec: PouchSpec = {
	      ...spec,
	      skuCount: 2,
	      skuQuantities: ["25000", "25000"],
	      skuNames: ["Y A", "Y B"],
	      skuFillMlPerChamber: ["3", "3"],
	      skuColorCounts: ["4", "4"],
	    };
	    const yRequest: CalculationInput = {
	      ...baseInput,
	      spec: ySpec,
	      quantity: "50000",
	      selectedCandidateId: "",
	      selectedCandidateTargetMargins: baseInput.targetMargins,
	    };
	    const originalY = calculatePouchCost(yRequest);
	    const candidate = originalY.recommendationCandidates!.find((item) => (
	      item.route === "Y" && item.orderLengthM === "3400"
	    ))!;
	    const selectedY = calculatePouchCost({
	      ...yRequest,
	      selectedCandidateId: candidate.id,
	      selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
	    });
	    const draft = buildQuotationDraft(selectedY, {
	      quotationNumber: "",
	      sourceHash: selectedY.audit.resultJsonSha256,
	      resultHash: selectedY.audit.resultJsonSha256,
	      widthMm: "50",
	      lengthMm: "90",
	      connected: "1",
	      skuNames: ["Y A", "Y B"],
	      targetMargin: "0.3",
	      printingMethod: selectedY.printingMethod,
	      filmComposition: "PET12+AL7+PET12+LLDPE50",
	      webWidthMm: 999,
	      lanes: 4,
	      pitchMm: "98",
	      pitchAddMm: "8",
	      prodMultiplier: 1,
	      colorCount: 8,
	      skus: candidate.adjustedSkuQuantities.map((quantity, index) => ({
	        name: index === 0 ? "Y A" : "Y B",
	        quantity,
	        fillMl: "3",
	        colorCount: "4",
	        orderLengthM: candidate.sasche?.skuOutputLengthsM?.[index] ?? "1700",
	        webWidthMm: 888,
	      })),
	      parameters: defaultParameters,
	      lossRate: defaultParameters.lossRate,
	      bulkUnitPrice: "0",
	      gravureParameters: defaultGravureRollParameters(),
	      calculationRequest: {
	        ...yRequest,
	        recommendationMode: true,
	        selectedCandidateId: candidate.id,
	        selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
	      },
	    });

	    const body = quotationBody(`S7-PROVENANCE-Y-MULTI-${Date.now()}`, draft, selectedY);
	    const response = await post(body);
	    expect(response.status).toBe(400);
	    await expect(response.json()).resolves.toMatchObject({ error: "pricing_snapshot_required" });
	  });

	  it("accepts a selected small-width Korean request using its actual production pattern", async () => {
	    const smallWidthRequest: CalculationInput = {
	      ...baseInput,
	      spec: { ...spec, sizeKey: "tube-35x80", colorCount: 4 },
	      quantity: "250000",
	      selectedCandidateId: "",
	      selectedCandidateTargetMargins: baseInput.targetMargins,
	    };
	    const candidate = calculatePouchCost(smallWidthRequest).recommendationCandidates
	      ?.find((item) => item.route === "K" && item.gravureRoll?.smallWidthTier);
	    expect(candidate).toBeDefined();

	    const selectedKRequest: CalculationInput = {
	      ...smallWidthRequest,
	      selectedCandidateId: candidate!.id,
	      selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
	    };
	    const selectedK = calculatePouchCost(selectedKRequest);
	    expect(selectedK.film.orderLengthM).toBe("12000");

	    const response = await post(quotationBody(
	      `S7-PROVENANCE-K-SMALL-${Date.now()}`,
	      draftFor(selectedK, selectedKRequest),
	      selectedK,
	    ));
	    expect(response.status).toBe(400);
	    await expect(response.json()).resolves.toMatchObject({ error: "pricing_snapshot_required" });
	  });

	  it("rejects a fabricated result hash before persistence", async () => {
    const body = quotationBody("S7-PROVENANCE-002");
    body.resultHash = "fabricated-hash";
    body.payload.resultHash = "fabricated-hash";
    const response = await post(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
  });

  it("rejects a mismatched checklist provenance hash", async () => {
    const body = quotationBody("S7-PROVENANCE-CHECKLIST");
    const checklistSnapshot = body.payload.calculationChecklistSnapshot;
    expect(checklistSnapshot).toBeDefined();
    if (!checklistSnapshot) throw new Error("Checklist snapshot was not built");
    checklistSnapshot.resultHash = "checklist-hash-mismatch";
    const response = await post(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
  });

  it("rejects a fabricated purchase-order SKU anchor", async () => {
    const body = quotationBody("S7-PROVENANCE-PURCHASE");
    const purchaseOrder = body.payload.purchaseOrder;
    const purchaseSku = purchaseOrder?.skuOrderDetails[0];
    expect(purchaseOrder).toBeDefined();
    expect(purchaseSku).toBeDefined();
    if (!purchaseOrder || !purchaseSku) throw new Error("Purchase-order snapshot was not built");
    purchaseSku.orderLengthM = `${Number(purchaseSku.orderLengthM) + 1}`;
    const response = await post(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
  });

  it("enforces recomputation when a manual-labelled record carries a result hash", async () => {
    const body = {
      ...quotationBody("S7-PROVENANCE-MANUAL-LABEL"),
      calculationVersion: "manual-entry",
    };
    const response = await post(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "calculation_provenance_invalid" });
  });

  it("keeps manual-entry quotations allowed and stores their authoritative quantity with the sales details", async () => {
    const response = await post({
      ...quotationBody("S7-PROVENANCE-MANUAL"),
      calculationVersion: "manual-entry",
      resultHash: "",
      calculationFilmTotal: "0",
      payload: {
        customerPostalCode: "577-0051",
        customerTelephone: "06-1234-5678",
        customerAddress: "大阪府柏原市テスト1-1",
        customerEmail: "manual@provenance.test",
        printingMethod: "digital",
        quantity: "10000",
        filmOrderLengthM: "500",
        calculationFilmTotal: "0",
      },
    });
    expect(response.status).toBe(201);
    const saved = await getQuotationByNumber("S7-PROVENANCE-MANUAL");
    expect(saved).toMatchObject({
      quantity: "50000", pricePerPiece: "9.9", subtotal: "495000", tax: "49500", grandTotal: "544500",
      payload: { quantity: "50000" },
    });
    expect(D(saved!.pricePerPiece).times(saved!.quantity).eq(saved!.subtotal)).toBe(true);
  });
});
