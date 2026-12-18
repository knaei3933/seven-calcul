// @vitest-environment node
// H3: main 4048dbb 엔진으로 실제 발행한 견적 데이터(fixture)를 HEAD 에서 재발행하면 201 이어야 한다.
// N-H1: 화면이 보내는 calculationVersion 문자열은 옛 식으로 보지 않는다 — 새 견적(원본 없음)은 현행 식.
// N-H2: 옛 버전 사칭(원본 없는 견적에 옛 식 값+옛 버전 문자열)은 400.
// N-H3: 4048dbb 그라비아 스냅샷도 저장 버전의 식으로 검증해 받아들인다.
import { copyFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calculatePouchCost, type CalculationInput, type CostResult } from "@/lib/calculation";
import { defaultParameters } from "@/lib/constants";
import { D } from "@/lib/decimal";
import { defaultGravureRollParameters } from "@/lib/gravure-roll";
import type { PouchSpec } from "@/lib/types";

const fixtureDir = join(process.cwd(), "tests", "fixtures");
const fixtureDb = join(fixtureDir, "legacy-4048dbb.db");
const fixtureJson = JSON.parse(readFileSync(join(fixtureDir, "legacy-quotes-4048dbb.json"), "utf-8")) as {
  authorToken: string;
  authorEmail: string;
  cases: { id: string; label: string; body: Record<string, unknown>; expected: { filmOrderLengthM: string; quantity: string; validUntil: string; calculationVersion: string } }[];
};

const databaseDirectory = await mkdtemp(join(tmpdir(), "legacy-formula-head-"));
const workingDb = join(databaseDirectory, "quotations.db");
process.env.POUCH_QUOTATION_DB = workingDb;
copyFileSync(fixtureDb, workingDb);

const { POST } = await import("@/app/api/quotations/route");
const { createSession } = await import("@/lib/auth-store");
const { getSqlClient } = await import("@/lib/db");

// fixture DB 의 원본 작성자(관리자)로 세션을 만든다(토큰 문자열 의존 제거).
const authorDb = await getSqlClient();
const authorRow = await authorDb.get<{ id: number; email: string }>("SELECT id, email FROM users WHERE email = ?", [fixtureJson.authorEmail]);
if (!authorRow) throw new Error("fixture author not found");
const authorSession = await createSession(Number(authorRow.id));
const authorToken = authorSession.token;

function issuanceRequest(body: unknown, token = authorToken): Request {
  const formData = new FormData();
  formData.set("payload", JSON.stringify(body));
  formData.set("pdf", new Blob([new TextEncoder().encode("%PDF-atomic")], { type: "application/pdf" }), "quotation.pdf");
  return new Request("http://localhost/api/quotations", { method: "POST", body: formData, headers: { cookie: `pouch_session=${token}` } });
}

async function post(body: unknown, token = authorToken): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await POST(issuanceRequest(body, token));
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {});

afterAll(async () => {
  await rm(databaseDirectory, { recursive: true, force: true });
});

describe("H3: 4048dbb engine quotes reissue on HEAD", () => {
  it.each(fixtureJson.cases.filter((item) => item.id !== "gravure"))(
    "reissues the $label legacy quotation (film=$expected.filmOrderLengthM)",
    async (item) => {
      const originalNumber = (item.body.quotationNumber as string) + "";
      const revision = {
        ...item.body,
        quotationNumber: `${originalNumber}-R`,
        validUntil: item.expected.validUntil,
        payload: { ...(item.body.payload as Record<string, unknown>), revisionOf: originalNumber },
      };
      // 원본 견적은 4048dbb 시절 발행분이 fixture DB 에 이미 존재한다(제너레이터가 발행).
      const response = await post(revision);
      if (response.status !== 201) {
        throw new Error(`reissue got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.record).toMatchObject({
        filmOrderLengthM: item.expected.filmOrderLengthM,
        quantity: item.expected.quantity,
      });
    },
  );

  it("issues a brand-new 3連 quotation created by the HEAD engine (N-H1)", async () => {
    const { buildRecalculatedQuotationDraft } = await import("@/lib/quotation-draft");
    const { calculateAutomaticQuotation } = await import("@/lib/quotation-pricing");
    const spec: PouchSpec = {
      sizeKey: "round-70x120",
      fillMlPerChamber: "3",
      connectedChambers: 3,
      fillingMethod: "hopper",
      fillingLanes: 4,
      isCustom: false,
      colorCount: 4,
      bulkUnitPrice: "0",
      skuCount: 1,
      skuNames: ["New"],
    };
    const request: CalculationInput = {
      spec,
      quantity: "20000",
      printingMethod: "digital",
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.3"],
    };
    const result: CostResult = calculatePouchCost(request);
    const quote = calculateAutomaticQuotation(result, "0.3", "10")!;
    const draft = buildRecalculatedQuotationDraft(result, request, {
      customerName: "새 견적 주식회사",
      customerCode: "",
      customerPostalCode: "577-0051",
      customerAddress: "大阪府柏原市テスト1-1",
      customerContact: "담당자",
      customerTelephone: "06-1234-5678",
      customerFax: "",
      customerEmail: "new@legacy.test",
      targetMargin: "0.3",
      selectedCandidateShortage: false,
      quotationNumber: "S7-NEW-TRIPLE",
      filmComposition: "PET12+AL7+PET12+LLDPE50",
      skuNames: ["New"],
    });
    const display = quote.display;
    const issuedBody = {
      quotationNumber: "S7-NEW-TRIPLE",
      status: "draft",
      issueDate: "2026-12-18",
      validUntil: "2027-02-18",
      customerName: "새 견적 주식회사",
      customerContact: "담당자",
      productName: "새 3연 파우치",
      sizeSummary: draft.sizeSummary,
      quantity: draft.quantity,
      fillingCostPerPiece: draft.fillingCostPerPiece,
      filmCostPerPiece: draft.filmCostPerPiece,
      filmMeterPrice: draft.filmMeterPrice,
      filmOrderLengthM: draft.filmOrderLengthM,
      calculationFilmTotal: draft.calculationFilmTotal,
      targetMargin: "0.3",
      taxRatePercent: "10",
      pricePerPiece: display.pricePerPiece,
      subtotal: display.subtotal,
      tax: display.tax,
      grandTotal: display.grandTotal,
      deliveryDate: "別途相談",
      paymentTerms: "別途相談",
      notes: "new-triple",
      calculationVersion: draft.calculationVersion,
      resultHash: draft.resultHash,
      payload: {
        customerPostalCode: "577-0051",
        customerTelephone: "06-1234-5678",
        customerAddress: "大阪府柏原市テスト1-1",
        customerEmail: "new@legacy.test",
        printingMethod: "digital",
        quantity: draft.quantity,
        filmOrderLengthM: draft.filmOrderLengthM,
        calculationFilmTotal: draft.calculationFilmTotal,
        calculationRequest: request,
        purchaseOrder: draft.purchaseOrder,
        calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
        resultHash: draft.resultHash,
        fillingUnitDisplay: display.fillingUnit,
        fillingAmountDisplay: display.fillingAmount,
        bulkUnitDisplay: display.bulkUnit,
        bulkAmountDisplay: display.bulkAmount,
        setupUnitDisplay: display.setupUnit,
        setupAmountDisplay: display.setupAmount,
        setupQuantity: String(quote.setupQuantity),
        copperUnitDisplay: display.copperColorUnit,
        copperColorCount: display.copperColorCount,
        copperAmountDisplay: display.copperAmount,
        customUnitDisplay: display.customUnit,
        customAmountDisplay: display.customAmount,
        customQuantity: display.customQuantity,
        filmUnitDisplay: display.filmUnit,
        filmPouchUnitDisplay: display.filmPouchUnit,
        filmAmountDisplay: display.filmAmount,
        adjustmentDisplay: display.adjustment,
        pricePerPieceDisplay: display.pricePerPiece,
        subtotalDisplay: display.subtotal,
        taxDisplay: display.tax,
        grandTotalDisplay: display.grandTotal,
        calculationVersion: draft.calculationVersion,
      },
    };
    const response = await post(issuedBody);
    if (response.status !== 201) {
      throw new Error(`new triple quote got ${response.status}: ${JSON.stringify(response.json)}`);
    }
    expect(response.json.record).toMatchObject({
      filmOrderLengthM: result.film.orderLengthM,
    });
  });

  it("rejects impersonated legacy versions on brand-new quotes (N-H2)", async () => {
    const legacyCase = fixtureJson.cases.find((item) => item.id === "t90-c3")!;
    for (const calculationVersion of ["2026-10.1", "manual-entry", "simulator-linked"]) {
      const body = {
        ...legacyCase.body,
        quotationNumber: `S7-IMPERSON-${calculationVersion.replace(/[^0-9A-Za-z]/g, "")}`,
        payload: {
          ...(legacyCase.body.payload as Record<string, unknown>),
          calculationVersion,
        },
        calculationVersion,
      };
      const response = await post(body);
      if (response.status !== 400) {
        throw new Error(`impersonated ${calculationVersion} got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.error).toBe("calculation_provenance_invalid");
    }
  });

  it("reissues the 4048dbb gravure quotation and issues the same snapshot under a new number (N-H3)", async () => {
    const gravure = fixtureJson.cases.find((item) => item.id === "gravure")!;
    const body = gravure.body as Record<string, unknown>;
    const originalNumber = body.quotationNumber as string;

    // 개정 발행(revision)
    const revision = {
      ...body,
      quotationNumber: `${originalNumber}-R`,
      validUntil: gravure.expected.validUntil,
      payload: { ...(body.payload as Record<string, unknown>), revisionOf: originalNumber },
    };
    const { getIssuedGravureQuotation } = await import("@/lib/gravure-quotation-revision");
    const authorDbProbe = await getSqlClient();
    const authorRowProbe = await authorDbProbe.get<{ id: number }>("SELECT id FROM users WHERE email = ?", [fixtureJson.authorEmail]);
    const actor = { id: Number(authorRowProbe!.id), email: fixtureJson.authorEmail, role: "admin" as const, sessionId: 0 };
    const found = await getIssuedGravureQuotation(originalNumber, actor);
    if (!found) throw new Error(`gravure original not found: ${originalNumber}`);
    const revisionResponse = await post(revision);
    if (revisionResponse.status !== 201) {
      throw new Error(`gravure reissue got ${revisionResponse.status}: ${JSON.stringify(revisionResponse.json)}`);
    }
    expect(revisionResponse.json.record).toMatchObject({ filmOrderLengthM: body.filmOrderLengthM });

    // 같은 스냅샷으로 새 번호 발행
    const sameSnapshot = {
      ...body,
      quotationNumber: `${originalNumber}-N2`,
      validUntil: gravure.expected.validUntil,
    };
    const newNumberResponse = await post(sameSnapshot);
    if (newNumberResponse.status !== 201) {
      throw new Error(`gravure same-snapshot got ${newNumberResponse.status}: ${JSON.stringify(newNumberResponse.json)}`);
    }
  });

  it("passes the sale-price approval validator for a panel-priced sale (F/H)", async () => {
    const { readDigitalQuotationSale, digitalSalesDisplay } = await import("@/lib/digital-quotation-sale");
    const { calculateAutomaticQuotation } = await import("@/lib/quotation-pricing");
    const spec: PouchSpec = {
      sizeKey: "round-70x120",
      fillMlPerChamber: "3",
      connectedChambers: 3,
      fillingMethod: "hopper",
      fillingLanes: 4,
      isCustom: false,
      colorCount: 4,
      bulkUnitPrice: "0",
      skuCount: 1,
      skuNames: ["New"],
    };
    const request: CalculationInput = {
      spec,
      quantity: "20000",
      printingMethod: "digital",
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.3"],
    };
    const result = calculatePouchCost(request);
    const quote = calculateAutomaticQuotation(result, "0.3", "10")!;
    const automaticSale = digitalSalesDisplay({
      pricePerPiece: quote.display.pricePerPiece,
      subtotal: quote.display.subtotal,
      tax: quote.display.tax,
      grandTotal: quote.display.grandTotal,
      fillingUnit: quote.display.fillingUnit,
      fillingAmount: quote.display.fillingAmount,
      bulkUnit: quote.display.bulkUnit,
      bulkAmount: quote.display.bulkAmount,
      setupUnit: quote.display.setupUnit,
      setupAmount: quote.display.setupAmount,
      copperColorUnit: quote.display.copperColorUnit,
      copperColorCount: quote.display.copperColorCount,
      customQuantity: quote.display.customQuantity,
      setupQuantity: String(quote.setupQuantity),
      copperAmount: quote.display.copperAmount,
      customUnit: quote.display.customUnit,
      customAmount: quote.display.customAmount,
      filmUnit: quote.display.filmUnit,
      filmPouchUnit: quote.display.filmPouchUnit,
      filmAmount: quote.display.filmAmount,
      adjustment: quote.display.adjustment,
    });
    // 패널 단가 150엔: 줄 고정 + 단순조정 흡수(클라이언트 applyEditedSubtotal 과 동일).
    const quantity = D(result.quantity);
    const panelPrice = D("150");
    const subtotal = panelPrice.times(quantity).floor();
    const saleLines = digitalSalesDisplay({ ...quote.display, setupQuantity: "1" });
    const lineTotal = D(saleLines.fillingAmountDisplay).plus(saleLines.bulkAmountDisplay)
      .plus(saleLines.setupAmountDisplay).plus(saleLines.filmAmountDisplay)
      .plus(saleLines.copperAmountDisplay).plus(saleLines.customAmountDisplay);
    const adjustment = subtotal.minus(lineTotal);
    const tax = subtotal.times("0.1").toDecimalPlaces(0);
    const grandTotal = subtotal.plus(tax);
    const salePayload = {
      quotationNumber: "S7-PANEL-FH",
      validUntil: "2027-02-18",
      quantity: result.quantity,
      filmOrderLengthM: result.film.orderLengthM,
      bulkUsageMl: result.bulkUsageMl,
      targetMargin: "0.3",
      taxRatePercent: "10",
      pricePerPiece: subtotal.div(quantity).toString(),
      subtotal: subtotal.toString(),
      tax: tax.toString(),
      grandTotal: grandTotal.toString(),
      payload: {
        ...saleLines,
        setupQuantity: "1",
        adjustmentDisplay: adjustment.eq(0) ? "-" : adjustment.toString(),
        pricePerPieceDisplay: panelPrice.toString(),
        subtotalDisplay: subtotal.toString(),
        taxDisplay: tax.toString(),
        grandTotalDisplay: grandTotal.toString(),
      },
    };
    const sale = readDigitalQuotationSale(salePayload);
    expect(sale).not.toBeNull();
    expect(sale!.values.pricePerPiece).toBe(panelPrice.toString());
    expect(sale!.values.subtotal).toBe(subtotal.toString());
  });

  describe("N-H2: legacy retry requires owner permission and stored-original match", () => {
    // 공통: 현재(HEAD) 엔진으로 만든 원본 견적(저자 소유, tube-50x90 3연).
    const issueCurrentOriginal = async (quotationNumber: string) => {
      const { buildRecalculatedQuotationDraft } = await import("@/lib/quotation-draft");
      const { calculateAutomaticQuotation } = await import("@/lib/quotation-pricing");
      const spec: PouchSpec = {
        sizeKey: "tube-50x90",
        fillMlPerChamber: "3",
        connectedChambers: 3,
        fillingMethod: "hopper",
        fillingLanes: 4,
        isCustom: false,
        colorCount: 4,
        bulkUnitPrice: "0",
        skuCount: 1,
        skuNames: ["New"],
      };
      const request: CalculationInput = {
        spec,
        quantity: "50000",
        printingMethod: "digital",
        parameters: defaultParameters,
        gravureParameters: defaultGravureRollParameters(),
        targetMargins: ["0.3"],
        recommendationMode: true,
        selectedCandidateId: "",
        selectedCandidateTargetMargins: ["0.3"],
      };
      const result: CostResult = calculatePouchCost(request);
      const quote = calculateAutomaticQuotation(result, "0.3", "10")!;
      const draft = buildRecalculatedQuotationDraft(result, request, {
        customerName: "현행 원본 주식회사",
        customerCode: "",
        customerPostalCode: "577-0051",
        customerAddress: "大阪府柏原市テスト1-1",
        customerContact: "담당자",
        customerTelephone: "06-1234-5678",
        customerFax: "",
        customerEmail: "customer@legacy.test",
        targetMargin: "0.3",
        selectedCandidateShortage: false,
        quotationNumber,
        filmComposition: "PET12+AL7+PET12+LLDPE50",
        skuNames: ["New"],
      });
      const display = quote.display;
      const createResponse = await post({
        quotationNumber,
        status: "draft",
        issueDate: "2026-12-18",
        validUntil: "2027-02-18",
        customerName: "현행 원본 주식회사",
        customerContact: "담당자",
        productName: "현행 파우치",
        sizeSummary: draft.sizeSummary,
        quantity: draft.quantity,
        fillingCostPerPiece: draft.fillingCostPerPiece,
        filmCostPerPiece: draft.filmCostPerPiece,
        filmMeterPrice: draft.filmMeterPrice,
        filmOrderLengthM: draft.filmOrderLengthM,
        calculationFilmTotal: draft.calculationFilmTotal,
        targetMargin: "0.3",
        taxRatePercent: "10",
        pricePerPiece: display.pricePerPiece,
        subtotal: display.subtotal,
        tax: display.tax,
        grandTotal: display.grandTotal,
        deliveryDate: "別途相談",
        paymentTerms: "別途相談",
        notes: "current-original",
        calculationVersion: draft.calculationVersion,
        resultHash: draft.resultHash,
        payload: {
          customerPostalCode: "577-0051",
          customerTelephone: "06-1234-5678",
          customerAddress: "大阪府柏原市テスト1-1",
          customerEmail: "customer@legacy.test",
          printingMethod: "digital",
          quantity: draft.quantity,
          filmOrderLengthM: draft.filmOrderLengthM,
          calculationFilmTotal: draft.calculationFilmTotal,
          calculationRequest: request,
          purchaseOrder: draft.purchaseOrder,
          calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
          resultHash: draft.resultHash,
          fillingUnitDisplay: display.fillingUnit,
          fillingAmountDisplay: display.fillingAmount,
          bulkUnitDisplay: display.bulkUnit,
          bulkAmountDisplay: display.bulkAmount,
          setupUnitDisplay: display.setupUnit,
          setupAmountDisplay: display.setupAmount,
          setupQuantity: String(quote.setupQuantity),
          copperUnitDisplay: display.copperColorUnit,
          copperColorCount: display.copperColorCount,
          copperAmountDisplay: display.copperAmount,
          customUnitDisplay: display.customUnit,
          customAmountDisplay: display.customAmount,
          customQuantity: display.customQuantity,
          filmUnitDisplay: display.filmUnit,
          filmPouchUnitDisplay: display.filmPouchUnit,
          filmAmountDisplay: display.filmAmount,
          adjustmentDisplay: display.adjustment,
          pricePerPieceDisplay: display.pricePerPiece,
          subtotalDisplay: display.subtotal,
          taxDisplay: display.tax,
          grandTotalDisplay: display.grandTotal,
          calculationVersion: draft.calculationVersion,
        },
      });
      if (createResponse.status !== 201) {
        throw new Error(`current original create got ${createResponse.status}: ${JSON.stringify(createResponse.json)}`);
      }
      return {
        quotationNumber,
        status: "draft",
        issueDate: "2026-12-18",
        validUntil: "2027-02-18",
        customerName: "현행 원본 주식회사",
        customerContact: "담당자",
        productName: "현행 파우치",
        sizeSummary: draft.sizeSummary,
        quantity: draft.quantity,
        fillingCostPerPiece: draft.fillingCostPerPiece,
        filmCostPerPiece: draft.filmCostPerPiece,
        filmMeterPrice: draft.filmMeterPrice,
        filmOrderLengthM: draft.filmOrderLengthM,
        calculationFilmTotal: draft.calculationFilmTotal,
        targetMargin: "0.3",
        taxRatePercent: "10",
        pricePerPiece: display.pricePerPiece,
        subtotal: display.subtotal,
        tax: display.tax,
        grandTotal: display.grandTotal,
        deliveryDate: "別途相談",
        paymentTerms: "別途相談",
        notes: "current-original",
        calculationVersion: draft.calculationVersion,
        resultHash: draft.resultHash,
        payload: {
          customerPostalCode: "577-0051",
          customerTelephone: "06-1234-5678",
          customerAddress: "大阪府柏原市テスト1-1",
          customerEmail: "customer@legacy.test",
          printingMethod: "digital",
          quantity: draft.quantity,
          filmOrderLengthM: draft.filmOrderLengthM,
          calculationFilmTotal: draft.calculationFilmTotal,
          calculationRequest: request,
          purchaseOrder: draft.purchaseOrder,
          calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
          resultHash: draft.resultHash,
          fillingUnitDisplay: display.fillingUnit,
          fillingAmountDisplay: display.fillingAmount,
          bulkUnitDisplay: display.bulkUnit,
          bulkAmountDisplay: display.bulkAmount,
          setupUnitDisplay: display.setupUnit,
          setupAmountDisplay: display.setupAmount,
          setupQuantity: String(quote.setupQuantity),
          copperUnitDisplay: display.copperColorUnit,
          copperColorCount: display.copperColorCount,
          copperAmountDisplay: display.copperAmount,
          customUnitDisplay: display.customUnit,
          customAmountDisplay: display.customAmount,
          customQuantity: display.customQuantity,
          filmUnitDisplay: display.filmUnit,
          filmPouchUnitDisplay: display.filmPouchUnit,
          filmAmountDisplay: display.filmAmount,
          adjustmentDisplay: display.adjustment,
          pricePerPieceDisplay: display.pricePerPiece,
          subtotalDisplay: display.subtotal,
          taxDisplay: display.tax,
          grandTotalDisplay: display.grandTotal,
          calculationVersion: draft.calculationVersion,
        },
      };
    };

    it("rejects legacy values that reference own current-era original (same spec)", async () => {
      const legacy = fixtureJson.cases.find((item) => item.id === "t90-c3")!;
      const originalBody = await issueCurrentOriginal("S7-CURR-T90C3-GATE");
      const attack = {
        ...legacy.body,
        quotationNumber: "S7-ATTACK-OWN-CURRENT",
        validUntil: "2027-02-18",
        payload: { ...(legacy.body.payload as Record<string, unknown>), revisionOf: "S7-CURR-T90C3-GATE" },
      };
      const response = await post(attack);
      if (response.status !== 400) {
        throw new Error(`own current original attack got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.error).toBe("calculation_provenance_invalid");
    });

    it("rejects legacy values with a different spec via revisionOf (spec change)", async () => {
      const legacyOtherSpec = fixtureJson.cases.find((item) => item.id === "r120c3-3")!;
      const originalBody = await issueCurrentOriginal("S7-CURR-T90C3-GATE2");
      const attack = {
        ...legacyOtherSpec.body,
        quotationNumber: "S7-ATTACK-OTHER-SPEC",
        validUntil: "2027-02-18",
        payload: { ...(legacyOtherSpec.body.payload as Record<string, unknown>), revisionOf: "S7-CURR-T90C3-GATE2" },
      };
      const response = await post(attack);
      if (response.status !== 400) {
        throw new Error(`other spec attack got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.error).toBe("calculation_provenance_invalid");
    });

    it("rejects an author's spec-changed legacy retry against their own legacy original (author attack)", async () => {
      // 작성자가 자기 옛 원본을 revisionOf 로 걸고 사양·수량을 바꾼 뒤 옛 식 값을 제출하면 400.
      // 원본은 현행 식과 결과가 다른 사양(70×120 3연)이어야 옛 식 게이트가 실제로 열리는 상황을 본다.
      const legacy = fixtureJson.cases.find((item) => item.id === "r120-c3")!;
      const originalNumber = String(legacy.body.quotationNumber);
      const originalPayload = legacy.body.payload as Record<string, unknown>;
      const originalRequest = JSON.parse(JSON.stringify(originalPayload.calculationRequest)) as CalculationInput;
      // 사양을 70×120 3연·수량 50,000 으로 바꾸고 옛 식으로 계산한 값을 제출한다(사칭 시도).
      const attackRequest: CalculationInput = {
        ...originalRequest,
        quantity: "50000",
        spec: {
          ...originalRequest.spec,
          sizeKey: "round-60x80",
          connectedChambers: 3,
          skuNames: ["Attacked"],
        },
      };
      const { withFilmFormula } = await import("@/lib/size-calculations");
      const legacyResult = withFilmFormula(
        { legacy: true, calculationVersion: legacy.expected.calculationVersion },
        () => calculatePouchCost(attackRequest),
      );
      // 공격자처럼 스냅샷·해시·표시값까지 일관된 옛 식 제출물을 만든다.
      const { buildRecalculatedQuotationDraft } = await import("@/lib/quotation-draft");
      const { calculateAutomaticQuotation } = await import("@/lib/quotation-pricing");
      const attackDraft = buildRecalculatedQuotationDraft(legacyResult, attackRequest, {
        customerName: String(legacy.body.customerName),
        customerCode: "",
        customerPostalCode: String(originalPayload.customerPostalCode),
        customerAddress: String(originalPayload.customerAddress),
        customerContact: String(legacy.body.customerContact),
        customerTelephone: String(originalPayload.customerTelephone),
        customerFax: "",
        customerEmail: String(originalPayload.customerEmail),
        targetMargin: String(legacy.body.targetMargin),
        selectedCandidateShortage: false,
        quotationNumber: "S7-ATTACK-AUTHOR-SPEC",
        filmComposition: "PET12+AL7+PET12+LLDPE50",
        skuNames: ["Attacked"],
      });
      const attackQuote = calculateAutomaticQuotation(legacyResult, String(legacy.body.targetMargin), String(legacy.body.taxRatePercent))!;
      const attackDisplay = attackQuote.display;
      const { digitalSalesDisplay } = await import("@/lib/digital-quotation-sale");
      const attackLines = digitalSalesDisplay({ ...attackDisplay, setupQuantity: attackQuote.setupQuantity.toString() });
      const attack = {
        ...legacy.body,
        quotationNumber: "S7-ATTACK-AUTHOR-SPEC",
        validUntil: "2027-02-18",
        quantity: attackDraft.quantity,
        filmOrderLengthM: attackDraft.filmOrderLengthM,
        calculationFilmTotal: attackDraft.calculationFilmTotal,
        filmCostPerPiece: attackDraft.filmCostPerPiece,
        pricePerPiece: attackDisplay.pricePerPiece,
        subtotal: attackDisplay.subtotal,
        tax: attackDisplay.tax,
        grandTotal: attackDisplay.grandTotal,
        calculationVersion: legacy.expected.calculationVersion,
        resultHash: attackDraft.resultHash,
        payload: {
          ...(attackDraft as unknown as Record<string, unknown>),
          ...attackLines,
          revisionOf: originalNumber,
          calculationVersion: legacy.expected.calculationVersion,
        },
      };
      const response = await post(attack);
      if (response.status !== 400) {
        throw new Error(`author spec-change attack got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.error).toBe("calculation_provenance_invalid");
    });

    it("rejects legacy values referencing another user's legacy original", async () => {
      const { createSession, createUser } = await import("@/lib/auth-store");
      const attacker = await createUser({
        email: "attacker@other-company.example",
        name: "Attacker",
        password: "attacker-password",
        role: "user",
      });
      const attackerSession = await createSession(attacker.id);
      const legacy = fixtureJson.cases.find((item) => item.id === "t90-c3")!;
      const attack = {
        ...legacy.body,
        quotationNumber: "S7-ATTACK-OTHER-LEGACY",
        validUntil: "2027-02-18",
        payload: { ...(legacy.body.payload as Record<string, unknown>), revisionOf: "S7-LEGACY-T90-C3" },
      };
      const response = await post(attack, attackerSession.token);
      if (response.status !== 400) {
        throw new Error(`other user legacy attack got ${response.status}: ${JSON.stringify(response.json)}`);
      }
      expect(response.json.error).toBe("calculation_provenance_invalid");
    });

    it("rejects legacy values referencing another user's current-era original", async () => {
      const { createSession, createUser } = await import("@/lib/auth-store");
      const attacker = await createUser({
        email: "attacker2@other-company.example",
        name: "Attacker 2",
        password: "attacker-password-2",
        role: "user",
      });
      const attackerSession = await createSession(attacker.id);
      const originalBody = await issueCurrentOriginal("S7-CURR-T90C3-GATE3");
      const attack = {
        ...originalBody,
        quotationNumber: "S7-ATTACK-OTHER-CURRENT",
        validUntil: "2027-02-18",
        payload: { ...(originalBody.payload as Record<string, unknown>), revisionOf: "S7-CURR-T90C3-GATE3" },
      };
      const response = await post(attack, attackerSession.token);
      if (response.status !== 400) {
        throw new Error(`other user current attack got ${response.status}: ${JSON.stringify(response.json)}`);
      }
    });
  });

  it("reissues a brand-new quotation again with the current formula", async () => {
    const fixtureDigital = fixtureJson.cases.find((item) => item.id === "t90-c1")!;
    const base = fixtureDigital.body as Record<string, unknown>;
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
      skuNames: ["Current"],
    };
    const request: CalculationInput = {
      spec,
      quantity: "50000",
      printingMethod: "digital",
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.3"],
    };
    const result = calculatePouchCost(request);
    const { buildRecalculatedQuotationDraft } = await import("@/lib/quotation-draft");
    const draft = buildRecalculatedQuotationDraft(result, request, {
      customerName: base.customerName as string,
      customerCode: base.customerCode as string,
      customerPostalCode: base.customerPostalCode as string,
      customerAddress: base.customerAddress as string,
      customerContact: base.customerContact as string,
      customerTelephone: base.customerTelephone as string,
      customerFax: base.customerFax as string,
      customerEmail: base.customerEmail as string,
      targetMargin: "0.3",
      selectedCandidateShortage: false,
      quotationNumber: "S7-CURRENT-1",
      filmComposition: "PET12+AL7+PET12+LLDPE50",
      skuNames: ["Current"],
    });
    const body = {
      ...(fixtureDigital.body as Record<string, unknown>),
      quotationNumber: "S7-CURRENT-1",
      filmOrderLengthM: draft.filmOrderLengthM,
      calculationFilmTotal: draft.calculationFilmTotal,
      resultHash: draft.resultHash,
      payload: {
        ...(fixtureDigital.body.payload as Record<string, unknown>),
        quantity: draft.quantity,
        filmOrderLengthM: draft.filmOrderLengthM,
        calculationFilmTotal: draft.calculationFilmTotal,
        calculationRequest: request,
        calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
        purchaseOrder: draft.purchaseOrder,
        resultHash: draft.resultHash,
        calculationVersion: draft.calculationVersion,
      },
      calculationVersion: draft.calculationVersion,
    };
    const created = await post(body);
    if (created.status !== 201) {
      throw new Error(`new quote create got ${created.status}: ${JSON.stringify(created.json)}`);
    }
    const revision = {
      ...body,
      quotationNumber: "S7-CURRENT-1-R",
      payload: { ...(body.payload as Record<string, unknown>), revisionOf: "S7-CURRENT-1" },
    };
    const response = await post(revision);
    if (response.status !== 201) {
      throw new Error(`new quote reissue got ${response.status}: ${JSON.stringify(response.json)}`);
    }
  });
});
