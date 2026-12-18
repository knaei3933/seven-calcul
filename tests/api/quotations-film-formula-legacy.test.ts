// @vitest-environment node
// H3: 4048dbb(구버전 2026-10.1 식)로 만든 1·2·3·4연 견적의 재발행이 201이어야 한다.
// 저장된 calculationVersion 의 옛 식으로 provenance 를 검증한다(새 식 재계산은 「再計算」 시에만).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { calculatePouchCost, type CalculationInput, type CostResult } from "@/lib/calculation";
import { CALCULATION_VERSION, defaultParameters, standardSizeMasterForSpec } from "@/lib/constants";
import { defaultGravureRollParameters } from "@/lib/gravure-roll";
import { withFilmFormula } from "@/lib/size-calculations";
import { buildQuotationDraft, type QuotationDraft } from "@/lib/quotation-draft";
import { calculateAutomaticQuotation } from "@/lib/quotation-pricing";
import { D } from "@/lib/decimal";
import type { PouchSpec } from "@/lib/types";

const databaseDirectory = await mkdtemp(join(tmpdir(), "quotation-legacy-formula-test-"));
process.env.POUCH_QUOTATION_DB = join(databaseDirectory, "quotations.db");
process.env.ADMIN_EMAIL = "admin@legacy.test";
process.env.ADMIN_PASSWORD = "admin-legacy-password";
process.env.ADMIN_NAME = "Legacy Admin";
const { POST } = await import("@/app/api/quotations/route");
const { upsertFilmPrice } = await import("@/lib/film-price-store");
const { createSession, createUser } = await import("@/lib/auth-store");

const author = await createUser({
  email: "author@727.co.jp",
  name: "Legacy Author",
  password: "author-legacy-password",
  role: "user",
});
const authorSession = await createSession(author.id);

afterAll(async () => {
  await rm(databaseDirectory, { recursive: true, force: true });
});

const masterPrices = {
  lte570: { "500": "380", "1000": "330", "1500": "300" },
  "571to740": { "500": "415", "1000": "360", "1500": "325" },
};

beforeAll(async () => {
  for (const [band, tiers] of Object.entries(masterPrices)) {
    for (const [tier, unitPriceYenPerM] of Object.entries(tiers)) {
      await upsertFilmPrice({ band: band as "lte570" | "571to740", tier, unitPriceYenPerM, effectiveFrom: "2020-01-01", memo: "" }, author.name);
    }
  }
});

const legacyVersion = "2026-10.1"; // 4048dbb 의 CALCULATION_VERSION

const cases = [
  { id: "single", label: "1連", sizeKey: "tube-50x90", connectedChambers: 1 as const, quantity: "50000" },
  { id: "twin-dedicated", label: "2連", sizeKey: "round-60x80-2", connectedChambers: 2 as const, quantity: "20000" },
  { id: "triple-dedicated", label: "3連", sizeKey: "round-70x120", connectedChambers: 3 as const, quantity: "20000" },
  { id: "quad", label: "4連", sizeKey: "round-60x80", connectedChambers: 4 as const, quantity: "20000" },
] as const;

function legacyQuoteFixture(
  quotationNumber: string,
  item: (typeof cases)[number],
): { body: Record<string, unknown>; legacyResult: CostResult; request: CalculationInput } {
  const spec: PouchSpec = {
    sizeKey: item.sizeKey,
    fillMlPerChamber: "3",
    connectedChambers: item.connectedChambers,
    fillingMethod: "hopper",
    fillingLanes: 4,
    isCustom: false,
    colorCount: 4,
    bulkUnitPrice: "0",
    skuCount: 1,
    skuNames: ["Legacy"],
  };
  const request: CalculationInput = {
    spec,
    quantity: item.quantity,
    printingMethod: "digital",
    parameters: { ...defaultParameters, filmUnitPrices: masterPrices },
    gravureParameters: defaultGravureRollParameters(),
    targetMargins: ["0.3"],
    recommendationMode: true,
    selectedCandidateId: "",
    selectedCandidateTargetMargins: ["0.3"],
  };
  // 4048dbb 엔진(구 식)으로 계산한 결과를 재현한다.
  const legacyResult = withFilmFormula({ legacy: true }, () => calculatePouchCost(request));
  const size = legacyQuoteSize(item.sizeKey, item.connectedChambers);
  const draft: QuotationDraft = buildQuotationDraft(legacyResult, {
    quotationNumber: "",
    sourceHash: legacyResult.audit.resultJsonSha256,
    resultHash: legacyResult.audit.resultJsonSha256,
    widthMm: size.widthMm,
    lengthMm: size.lengthMm,
    connected: String(item.connectedChambers),
    skuNames: ["Legacy"],
    targetMargin: "0.3",
    printingMethod: legacyResult.printingMethod,
    filmComposition: "PET12+AL7+PET12+LLDPE50",
    webWidthMm: size.webWidthMm,
    lanes: size.lanes,
    pitchMm: D(size.lengthMm).plus(size.pitchAddMm).toString(),
    pitchAddMm: size.pitchAddMm,
    prodMultiplier: size.prodMultiplier,
    colorCount: 4,
    skus: [{
      name: "Legacy",
      quantity: legacyResult.quantity,
      fillMl: "3",
      colorCount: "4",
      webWidthMm: size.webWidthMm,
    }],
    parameters: { ...defaultParameters, filmUnitPrices: masterPrices },
    lossRate: defaultParameters.lossRate,
    bulkUnitPrice: "0",
    gravureParameters: defaultGravureRollParameters(),
    calculationRequest: request,
  });
  const quote = calculateAutomaticQuotation(legacyResult, draft.targetMargin, "10")!;
  const body: Record<string, unknown> = {
    quotationNumber,
    status: "draft",
    issueDate: "2026-11-15",
    validUntil: "2027-01-15",
    customerName: "레거시 주식회사",
    customerContact: "담당자",
    productName: "레거시 파우치",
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
    notes: "legacy-formula",
    calculationVersion: legacyVersion,
    resultHash: legacyResult.audit.resultJsonSha256,
    payload: {
      customerPostalCode: "577-0051",
      customerTelephone: "06-1234-5678",
      customerAddress: "大阪府柏原市テスト1-1",
      customerEmail: "customer@legacy.test",
      printingMethod: draft.printingMethod,
      quantity: draft.quantity,
      filmOrderLengthM: draft.filmOrderLengthM,
      calculationFilmTotal: draft.calculationFilmTotal,
      calculationRequest: draft.calculationRequest,
      purchaseOrder: draft.purchaseOrder,
      calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
      resultHash: legacyResult.audit.resultJsonSha256,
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
      calculationVersion: legacyVersion,
    },
  };
  return { body, legacyResult, request };
}

function legacyQuoteSize(sizeKey: string, connectedChambers: number) {
  return standardSizeMasterForSpec({ sizeKey: sizeKey as never, connectedChambers: connectedChambers as 1 | 2 | 3 | 4 });
}

function issuanceRequest(body: unknown, token = authorSession.token): Request {
  const formData = new FormData();
  formData.set("payload", JSON.stringify(body));
  formData.set("pdf", new Blob([new TextEncoder().encode("%PDF-atomic")], { type: "application/pdf" }), "quotation.pdf");
  return new Request("http://localhost/api/quotations", { method: "POST", body: formData, headers: { cookie: `pouch_session=${token}` } });
}

describe("legacy film formula provenance", () => {
  it.each(cases)("reissues the 2026-10.1 $label quotation with the stored formula", async (item) => {
    const originalNumber = `S7-LEGACY-F-${item.id.toUpperCase()}`;
    const fixture = legacyQuoteFixture(originalNumber, item);
    // 구버전 해시는 현재(신규) 식으로는 재현되지 않는다(변경 전 동작 = 400).
    expect(fixture.legacyResult.audit.calculationVersion).toBe(CALCULATION_VERSION);
    const created = await POST(issuanceRequest(fixture.body));
    if (created.status !== 201) {
      const detail = await created.json();
      throw new Error(`create got ${created.status}: ${JSON.stringify(detail)}`);
    }
    expect(created.status).toBe(201);
    const createdRecord = (await created.json()).record as { validUntil: string };

    const revision = {
      ...fixture.body,
      quotationNumber: `${originalNumber}-R2`,
      validUntil: createdRecord.validUntil,
      payload: { ...(fixture.body.payload as Record<string, unknown>), revisionOf: originalNumber },
    };
    const response = await POST(issuanceRequest(revision));
    if (response.status !== 201) {
      const message = await response.json();
      throw new Error(`expected 201, got ${response.status}: ${JSON.stringify(message)}`);
    }
    await expect(response.json()).resolves.toMatchObject({
      record: {
        calculationVersion: legacyVersion,
        filmOrderLengthM: fixture.body.filmOrderLengthM,
      },
    });
  });
});
