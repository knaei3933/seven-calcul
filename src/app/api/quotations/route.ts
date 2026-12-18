import { NextResponse } from "next/server";
import {
  canReuseQuotationValidity,
  getQuotationByNumber,
  getQuotationPdfDownloadMeta,
  InvalidQuotationPdfError,
  listQuotations,
  MAX_QUOTATION_PDF_BYTES,
  QuotationOwnershipConflictError,
  QuotationActionForbiddenError,
  QuotationCanonicalPdfExistsError,
  QuotationHistoricalPriceValidityError,
  QuotationOwnerPrefixMismatchError,
  UnresolvedQuotationOwnerError,
  saveIssuedQuotation,
  validateQuotationInput,
} from "@/lib/quotation-store";
import { readCalculationChecklistSnapshot, type CalculationChecklistSnapshot } from "@/lib/calculation-checklist";
import { calculatePouchCost, type CalculationInput, type CostResult } from "@/lib/calculation";
import { canonicalize } from "@/lib/canonical-json";
import { isCalculationRequest } from "@/lib/calculation-provenance";
import {
  digitalFilmPricesHash,
  hasDigitalFilmPriceApproval,
  signIssuedDigitalSaleApproval,
  verifyDigitalSalePriceApproval,
} from "@/lib/digital-film-authority";
import { digitalSaleTaxMismatchMessage, digitalSalesDisplay, issuedDigitalSalesDisplay, mismatchedDigitalSalesDisplay, parseSalesDisplay, type DigitalQuotationSale } from "@/lib/digital-quotation-sale";
import {
  canSelfApproveDigitalQuotationSale,
  getReusableDigitalQuotationSale,
  isExpiredIssuedDigitalOriginal,
  readIssuableDigitalQuotationSale,
} from "@/lib/digital-quotation-sale-authority";
import { getIssuedGravureQuotation } from "@/lib/gravure-quotation-revision";
import { resolveCurrentFilmUnitPrices } from "@/lib/film-price-store";
import { D, parseDecimal } from "@/lib/decimal";
import { calculateAutomaticQuotation, COPPER_TARGET_MARGIN_RATE, GRAVURE_SALES_LINE_FIELDS } from "@/lib/quotation-pricing";
import { activeMaterialWidthMm, type PurchaseOrderSnapshot } from "@/lib/purchase-order";
import { CALCULATION_VERSION, defaultParameters, GRAVURE_MASTER_CALCULATION_VERSION } from "@/lib/constants";
import { withFilmFormula, type FilmFormulaOptions } from "@/lib/size-calculations";
import { defaultGravureRollParameters, GRAVURE_ROLL_COPPER_PLATE_MINIMUM_YEN } from "@/lib/gravure-roll";
import { candidateSkuOrderLengthM } from "@/lib/print-recommendation";
import { quotationOwnerDomainOf, type QuotationRecord, type QuotationRecordInput } from "@/lib/quotation-shared";
import { getSessionUser, type AuthenticatedUser } from "@/lib/api-auth";
import {
  canMutateQuotation,
  canPerformOwnerWorkflowAction,
  canReadQuotation,
} from "@/lib/quotation-access";
import { buildFilmQuotationFromRecord, buildQuotationPdfFileName } from "@/lib/film-quotation";
import {
  GravureDurableDatabaseRequiredError,
  GravureInfrastructureError,
  GRAVURE_SNAPSHOT_CALCULATION_VERSION,
  hasCurrentGravureSnapshotMasters,
  isGravureSnapshotIssuanceEnabled,
  verifyGravureSnapshotIssuance,
} from "@/lib/gravure-price-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function decimalEquals(left: unknown, right: unknown): boolean {
  try {
    return D(String(left)).eq(D(String(right)));
  } catch (error) {
    return false;
  }
}

function hasMeaningfulFilmTotal(value: unknown): boolean {
  try {
    return typeof value === "string" && D(value).gt(0);
  } catch (error) {
    return false;
  }
}

function hasCalculationArtifacts(input: QuotationRecordInput): boolean {
  return input.calculationVersion === "simulator-linked"
    || input.payload.calculationRequest != null
    || input.payload.calculationChecklistSnapshot != null
    || input.payload.purchaseOrder != null
    || hasMeaningfulFilmTotal(input.payload.calculationFilmTotal);
}

function hasValidChecklist(
  snapshot: CalculationChecklistSnapshot,
  result: CostResult,
  request: CalculationInput,
): boolean {
  const expectedParameters = { ...defaultParameters, ...request.parameters };
  const expectedGravureParameters = request.gravureParameters ?? defaultGravureRollParameters();
  const expectedSkuCount = result.film.skuCosts.length > 0
    ? result.film.skuCosts.length
    : request.spec.skuQuantities?.length ?? request.spec.skuCount;
  return snapshot.sourceHash === result.audit.resultJsonSha256
    && snapshot.resultHash === result.audit.resultJsonSha256
    && decimalEquals(snapshot.quantity, result.quantity)
    && decimalEquals(snapshot.film.filmBaseCost, result.film.filmBaseCost)
    && decimalEquals(snapshot.film.filmTotal, result.film.filmTotal)
    && decimalEquals(snapshot.film.unitPrice, result.film.unitPrice)
    && decimalEquals(snapshot.film.lossM, result.film.lossM)
    && decimalEquals(snapshot.film.effectiveLengthM, result.film.effectiveLengthM)
    && decimalEquals(snapshot.film.shippingTrips, result.film.shippingTrips)
    && decimalEquals(snapshot.film.domesticShipping, result.film.domesticShipping)
    && decimalEquals(snapshot.film.overseasShipping, result.film.overseasShipping)
    && decimalEquals(snapshot.film.customs, result.film.customs)
    && decimalEquals(snapshot.bulkCost, result.bulkCost)
    && decimalEquals(snapshot.variableProcessingTotal, result.variableProcessingTotal)
    && decimalEquals(snapshot.fixedLotCost, result.fixedLotCost)
    && decimalEquals(snapshot.customCharge, result.customCharge)
    && decimalEquals(snapshot.costTotal, result.costTotal)
    && decimalEquals(snapshot.totalCostPerPiece, result.totalCostPerPiece)
    && snapshot.sellingPrices.length === result.sellingPrices.length
    && snapshot.sellingPrices.every((price, index) => {
      const expectedPrice = result.sellingPrices[index];
      return decimalEquals(price.margin, expectedPrice.margin)
        && decimalEquals(price.pricePerPiece, expectedPrice.pricePerPiece)
        && decimalEquals(price.totalSales, expectedPrice.totalSales)
        && decimalEquals(price.profit, expectedPrice.profit);
    })
    && decimalEquals(snapshot.parameters.lossRate, expectedParameters.lossRate)
    && decimalEquals(snapshot.parameters.lossMinM, expectedParameters.lossMinM)
    && decimalEquals(snapshot.parameters.domesticShippingPerTrip, expectedParameters.domesticShippingPerTrip)
    && decimalEquals(snapshot.parameters.overseasShippingPerTrip, expectedParameters.overseasShippingPerTrip)
    && decimalEquals(snapshot.parameters.customsThreshold, expectedParameters.customsThreshold)
    && decimalEquals(snapshot.parameters.customsHighCharge, expectedParameters.customsHighCharge)
    && decimalEquals(snapshot.parameters.customsPerTrip, expectedParameters.customsPerTrip)
    && (!snapshot.gravure || (
      decimalEquals(snapshot.gravure.copperPlateCostYen, result.gravure?.copperPlateCostYen ?? "0")
      && snapshot.gravure.copperPlateCount === result.gravure?.copperPlateCount
      && decimalEquals(snapshot.gravure.copperPlateUnitPriceYen, result.gravure?.copperPlateUnitPriceYen ?? "0")
    ))
    && (!snapshot.gravureParameters || Object.entries(expectedGravureParameters).every(([key, value]) => (
      decimalEquals(snapshot.gravureParameters?.[key as keyof typeof snapshot.gravureParameters], value)
    )))
    && (snapshot.skus?.length ?? 0) === expectedSkuCount
    && (snapshot.skus ?? []).every((sku, index) => {
      const expected = result.film.skuCosts[index];
      return !expected
        || decimalEquals(sku.quantity, expected.quantity)
        && decimalEquals(sku.orderLengthM, expected.orderLengthM)
        && decimalEquals(sku.unitPriceYen ?? result.film.unitPrice, expected.unitPriceYen);
    });
}

function hasValidPurchaseOrder(
  order: PurchaseOrderSnapshot,
  result: CostResult,
  request: CalculationInput,
): boolean {
  const activeWidthMm = activeMaterialWidthMm(result);
  if (activeWidthMm == null || !decimalEquals(order.webWidthMm, activeWidthMm)) return false;
  if (order.filmCostYen === undefined || !decimalEquals(order.filmCostYen, result.film.filmTotal)) return false;
  const expectedWidths = result.film.skuCosts.length > 0
    ? result.film.skuCosts.map((sku) => sku.webWidthMm)
    : activeWidthMm == null ? [] : [activeWidthMm];
  if (
    !Array.isArray(order.webWidthsMm)
    || order.webWidthsMm.length !== expectedWidths.length
    || order.webWidthsMm.some((width, index) => !decimalEquals(width, expectedWidths[index]))
  ) return false;
  const expectedRoute = result.sasche ? "Y" : result.gravure ? "K" : undefined;
  if (order.procurementRoute !== expectedRoute) return false;
  if (order.printingMethod !== result.printingMethod) return false;
  if (!decimalEquals(order.pouchQuantity, result.quantity)) return false;
  if (!decimalEquals(order.requiredLengthM, result.film.requiredLengthM)) return false;
  if (!decimalEquals(order.orderLengthM, result.film.orderLengthM)) return false;
  if (!decimalEquals(order.effectiveLengthM, result.film.effectiveLengthM)) return false;
  if (!decimalEquals(order.lossM, result.film.lossM)) return false;
  if (!decimalEquals(order.gravureLossM ?? result.film.lossM, result.film.lossM)) return false;
  const expectedSkuOrderLengths = result.sasche?.skuOutputLengthsM;
  if (
    (expectedSkuOrderLengths == null && order.skuOrderLengthsM !== undefined)
    || (expectedSkuOrderLengths != null && (
      order.skuOrderLengthsM?.length !== expectedSkuOrderLengths.length
      || order.skuOrderLengthsM.some((length, index) => !decimalEquals(length, expectedSkuOrderLengths[index]))
    ))
  ) return false;
  if (result.gravure && result.gravure.copperPlateCount > 0) {
    const gravureParameters = request.gravureParameters ?? defaultGravureRollParameters();
    const expectedPlateWidthMm = D(result.gravure.materialWidthMm).plus(gravureParameters.copperPlateWidthExtraMm);
    const expectedPlateDiameterCm = D(gravureParameters.copperPlateMinimumDiameterMm).div(10);
    if (
      !order.copperPlate
      || order.copperPlate.quantity !== result.gravure.copperPlateCount
      || !decimalEquals(order.copperPlate.unitPriceYen, result.gravure.copperPlateUnitPriceYen)
      || !decimalEquals(order.copperPlate.priceYen, result.gravure.copperPlateCostYen)
      || !decimalEquals(order.copperPlate.plateWidthMm, expectedPlateWidthMm)
      || !decimalEquals(order.copperPlate.diameterMm, expectedPlateDiameterCm)
      || !decimalEquals(order.copperPlate.minimumPriceYen, GRAVURE_ROLL_COPPER_PLATE_MINIMUM_YEN)
    ) return false;
  }
  if (D(result.customCharge).gt(0)) {
    if (
      !order.customMold
      || !decimalEquals(order.customMold.costYen, result.customCharge)
      || !D(order.customMold.quantity).gt(0)
    ) return false;
  }


  const resultSkus = result.film.skuCosts;
  if (resultSkus.length > 0) {
    if (order.skuOrderDetails.length !== resultSkus.length) return false;
    return order.skuOrderDetails.every((sku, index) => {
      const expected = resultSkus[index];
      return decimalEquals(sku.quantity, expected.quantity)
        && decimalEquals(sku.orderLengthM, expected.orderLengthM)
        && decimalEquals(sku.webWidthMm, expected.webWidthMm);
    });
  }

	  const selectedCandidate = result.recommendationCandidates
	    ?.find((candidate) => candidate.id === result.selectedCandidateId);
	  const adjustedQuantities = selectedCandidate?.adjustedSkuQuantities
	    ?? request.spec.skuQuantities
	    ?? Array.from({ length: request.spec.skuCount }, () => request.quantity);
	  if (order.skuOrderDetails.length !== adjustedQuantities.length) return false;
  const totalQuantity = adjustedQuantities.reduce((total, value) => total.plus(D(value)), D(0));
  return order.skuOrderDetails.every((sku, index) => {
    const quantity = D(adjustedQuantities[index]);
    const allocatedOrderLength = selectedCandidate
      ? D(candidateSkuOrderLengthM(selectedCandidate, index, result.film.orderLengthM))
      : totalQuantity.gt(0)
        ? D(result.film.orderLengthM).times(quantity.div(totalQuantity))
        : D(result.film.orderLengthM);
	    return decimalEquals(sku.quantity, quantity)
	      && decimalEquals(sku.orderLengthM, allocatedOrderLength)
      && decimalEquals(sku.webWidthMm, activeWidthMm);
  });
}

function verifySimulatorCalculation(
  input: QuotationRecordInput,
  request: unknown,
  formula: FilmFormulaOptions | undefined = undefined,
) {
  const basis = input.payload;
  const snapshot = readCalculationChecklistSnapshot(basis.calculationChecklistSnapshot);
  const purchaseOrder = basis.purchaseOrder as PurchaseOrderSnapshot | undefined;
  if (!input.resultHash.trim()
    || basis.resultHash !== input.resultHash
    || !isCalculationRequest(request)
    || !snapshot
    || typeof basis.printingMethod !== "string"
    || typeof basis.quantity !== "string"
    || typeof basis.filmOrderLengthM !== "string"
    || typeof basis.calculationFilmTotal !== "string") return null;

  try {
    // 식(현행/구버전) 선택은 클라이언트가 보낸 문자열로 하지 않는다(N-H2).
    // 먼저 현행 식으로 검증하고, 재발행(revisionOf)이며 서버 DB 에 저장된 원본 기록이
    // 존재할 때 해시가 맞지 않으면 저장 원본의 버전(구 식)으로 다시 검증한다.
    // 새 견적(원본 없음)은 언제나 현행 식 — 옛 식 사칭은 400 이 된다.
    let result = calculatePouchCost(request);
    if (input.resultHash !== result.audit.resultJsonSha256 && formula) {
      result = withFilmFormula(formula, () => calculatePouchCost(request));
    }
    if (!purchaseOrder && D(result.customCharge).gt(0)) return null;
    const matches = input.resultHash === result.audit.resultJsonSha256
      && hasValidChecklist(snapshot, result, request)
      && basis.printingMethod === result.printingMethod
      && decimalEquals(basis.quantity, result.quantity)
      && decimalEquals(basis.filmOrderLengthM, result.film.orderLengthM)
      && decimalEquals(basis.calculationFilmTotal, result.film.filmTotal)
      && (!purchaseOrder || hasValidPurchaseOrder(purchaseOrder, result, request));
    return matches ? { result, checklist: snapshot } : null;
  } catch {
    return null;
  }
}

function invalidCalculationProvenance(message?: string): NextResponse {
  return NextResponse.json({ error: "calculation_provenance_invalid", ...(message ? { message } : {}) }, { status: 400 });
}

function rejectedDigitalTargetMargin(targetMargin: unknown): NextResponse | null {
  const margin = parseDecimal(targetMargin);
  if (!margin || margin.lte(0) || margin.gte(1)) {
    return NextResponse.json({
      error: "target_margin_invalid",
      message: "目標利益率は0%より大きく100%未満で入力してください。",
    }, { status: 400 });
  }
  return null;
}

function mismatchedDigitalSalesFields(
  input: QuotationRecordInput,
  lines: ReturnType<typeof digitalSalesDisplay>,
  display: NonNullable<ReturnType<typeof calculateAutomaticQuotation>>["display"],
): string[] {
  const totals = ["pricePerPiece", "subtotal", "tax", "grandTotal"] as const;
  return [
    ...totals.filter((field) => !parseSalesDisplay(input[field])?.eq(display[field])),
    ...mismatchedDigitalSalesDisplay(input.payload, lines),
  ];
}

/** 발행 시점 자체 승인: 권한 있는 발행자 이름으로 resultHash·판매 값 묶음 서명을 즉시 검증해 기록한다. */
function issueIssuerSaleApproval(
  user: AuthenticatedUser,
  resultHash: string,
  sale: DigitalQuotationSale,
): { approvedAt: string; expiresAt: string } | null {
  const approval = signIssuedDigitalSaleApproval(user, resultHash, sale);
  return approval ? verifyDigitalSalePriceApproval(approval, user, resultHash, sale) : null;
}

async function verifyDigitalIssuance(
  input: QuotationRecordInput,
  user: AuthenticatedUser,
  approvals: { film: unknown; sale: unknown },
  existing: QuotationRecord | null,
): Promise<NextResponse | null> {
  if (!input.resultHash.trim() && !hasCalculationArtifacts(input)) return null;
  const submitted = input.payload.calculationRequest;
  const recalculateMessage = "この見積書の計算条件を確認できません。見積書ページを再読み込みし、画面の案内に沿って再計算してください。";
  if (!isCalculationRequest(submitted) || input.payload.calculationChecklistSnapshot == null) {
    return invalidCalculationProvenance(recalculateMessage);
  }
  let pricesHash = digitalFilmPricesHash(submitted.parameters?.filmUnitPrices);
  const revisionOf = typeof input.payload.revisionOf === "string" ? input.payload.revisionOf.trim() : "";
  // 구버전 식 재검증(N-H2)은 다음을 모두 만족할 때만 허용한다:
  //  ① 요청자가 원본 기록에 대해 소유자 워크플로 권한이 있다.
  //  ② 제출한 resultHash 와 calculationRequest 가 원본에 저장된 것과 같다(사양·수량 무변경).
  //  ③ 원본이 현행 식 이전의 기록이다 — 서버가 저장 원본의 요청을 현행 식으로 재계산해
  //     저장 해시와 비교해 판정한다(클라이언트 문자열은 사용하지 않는다).
  const master = await resolveCurrentFilmUnitPrices();
  const masterHash = digitalFilmPricesHash(master);
  let filmFormula: FilmFormulaOptions | undefined;
  const originalRecord = revisionOf ? await getQuotationByNumber(revisionOf) : null;
  if (originalRecord) {
    // revisionOf 로 참조되는 원본은 소유자 워크플로 권한이 있어야 한다(N-H2: 남의 원본 참조 금지).
    const authorizedForOriginal = canPerformOwnerWorkflowAction(user, originalRecord)
      || canMutateQuotation(user, originalRecord);
    // 옛 식 재시도는 「제출한 resultHash·calculationRequest 가 원본에 저장된 것과 같을 때」만
    // 열고, 원본이 현행 식으로 재현되는 기록이면 구 식을 허용하지 않는다(서버 판정).
    const originalRequest = originalRecord.payload.calculationRequest;
    const sameRequest = isCalculationRequest(originalRequest)
      && isCalculationRequest(submitted)
      && canonicalize(submitted) === canonicalize(originalRequest);
    const sameResult = input.resultHash === originalRecord.resultHash;
    if (sameRequest && sameResult && authorizedForOriginal) {
      const currentRecalcHash = calculatePouchCost(originalRequest).audit.resultJsonSha256;
      if (currentRecalcHash !== originalRecord.resultHash) {
        filmFormula = { legacy: true, calculationVersion: originalRecord.calculationVersion };
      }
    } else if (!authorizedForOriginal && pricesHash && pricesHash === masterHash) {
      // 읽기 권한조차 없는 사용자가 현행 마스터 단가표로 남의 원본을 revisionOf 로 걸어
      // 검증을 통과시키려는 사칭은 400. 읽을 수 있는 사용자(예: 다른 회사 관리자)는
      // 기존 판매 예외 범위·단가 복원 권한 검사(409)를 그대로 통과한다.
      if (!canReadQuotation(user, originalRecord)) return invalidCalculationProvenance();
    }
  }

  if (!pricesHash && (!revisionOf || submitted.parameters?.filmUnitPrices != null)) {
    return invalidCalculationProvenance(submitted.parameters?.filmUnitPrices == null ? recalculateMessage : undefined);
  }

  if (!masterHash) throw new Error("invalid_digital_film_master");
  let request = submitted;
  let pricing: Record<string, unknown>;
  if (pricesHash === masterHash) {
    request = { ...submitted, parameters: { ...submitted.parameters, filmUnitPrices: master } };
    pricing = { source: "master", masterHash };
  } else if (pricesHash && hasDigitalFilmPriceApproval(approvals.film, user, input.resultHash, pricesHash, masterHash)) {
    pricing = { source: "manual", masterHash, approvedBy: user.id };
  } else {
    const original = originalRecord;
    const storedRequest = original?.payload.calculationRequest;
    const validUntil = original?.validUntil.slice(0, 10) ?? "";
    const storedPrices = isCalculationRequest(storedRequest) ? storedRequest.parameters?.filmUnitPrices : undefined;
    const storedChecklist = readCalculationChecklistSnapshot(original?.payload.calculationChecklistSnapshot);
    // 古い発行済み見積に要求単価表がない場合は、保存済みの計算チェックリストから復元する。
    const originalPrices = storedPrices ?? storedChecklist?.parameters.filmUnitPrices ?? defaultParameters.filmUnitPrices;
    const originalHash = digitalFilmPricesHash(originalPrices);
    if (!original || !canPerformOwnerWorkflowAction(user, original)
      || original.payload.printingMethod !== "digital" || original.resultHash !== input.resultHash
      || !canReuseQuotationValidity(input, original.validUntil) || !isCalculationRequest(storedRequest)
      || !originalHash || (pricesHash ? pricesHash !== originalHash : Boolean(storedPrices))
      || !(await getQuotationPdfDownloadMeta(original.id))) {
      return NextResponse.json({
        error: "digital_film_prices_changed",
        message: "原反マスターの単価が変わったか、この手入力単価の承認を確認できません。現行のマスター単価で再計算してください。",
      }, { status: 409 });
    }
    pricesHash = originalHash;
    request = { ...storedRequest, parameters: { ...storedRequest.parameters, filmUnitPrices: originalPrices } };
    pricing = { source: "issued_quote", quotationNumber: original.quotationNumber, validUntil };
  }

  const verified = verifySimulatorCalculation(input, request, filmFormula);
  if (verified?.result.printingMethod !== "digital") return invalidCalculationProvenance();
  const { result, checklist } = verified;
  if (!decimalEquals(checklist.bulkUsageMl, result.bulkUsageMl)) return invalidCalculationProvenance();
  const targetMarginRejected = rejectedDigitalTargetMargin(input.targetMargin);
  if (targetMarginRejected) return targetMarginRejected;
  if (!result.sellingPrices.some(({ margin }) => decimalEquals(margin, input.targetMargin))) {
    return NextResponse.json({
      error: "target_margin_not_calculated",
      message: "選択した目標利益率はサーバー計算に含まれていません。シミュレーターで「選択したプランを再計算」を実行してから見積書を作成してください。",
    }, { status: 409 });
  }
  const quotation = calculateAutomaticQuotation(result, input.targetMargin, input.taxRatePercent);
  if (!quotation) return invalidCalculationProvenance();
  const lines = digitalSalesDisplay({ ...quotation.display, setupQuantity: quotation.setupQuantity.toString() });
  const mismatched = mismatchedDigitalSalesFields(input, lines, quotation.display);
  if (mismatched.length > 0) {
    const saleInput = { ...input, quantity: result.quantity, filmOrderLengthM: result.film.orderLengthM, bulkUsageMl: result.bulkUsageMl };
    const sale = await readIssuableDigitalQuotationSale(saleInput, input.resultHash, revisionOf, user);
    let approval = sale && verifyDigitalSalePriceApproval(approvals.sale, user, input.resultHash, sale);
    const original = approval ? null : await getReusableDigitalQuotationSale(input, revisionOf, user);
    if (sale && !approval && !original
      && await canSelfApproveDigitalQuotationSale(input, revisionOf, originalRecord, user, existing)) {
      // 발행 권한이 있는 소속 사용자(또는 마스터 관리자)의 판매가 조정은 서버가 그 사용자
      // 이름으로 승인 서명을 발급해 발행을 통과시킨다. 승인자·시각은 digitalSalePricing 로 남고,
      // 서명은 resultHash·판매 값·발행자에 묶여 위조·타인 견적 재사용이 불가능하다.
      approval = issueIssuerSaleApproval(user, input.resultHash, sale);
    }
    if (!approval && !original) {
      const taxMessage = sale ? null : digitalSaleTaxMismatchMessage(saleInput);
      if (taxMessage) {
        return NextResponse.json({ error: "digital_sales_tax_mismatch", message: taxMessage, fields: mismatched }, { status: 409 });
      }
      const expired = sale && !existing && revisionOf && await isExpiredIssuedDigitalOriginal(originalRecord, user);
      return NextResponse.json({
        error: sale ? "digital_sale_price_approval_required" : "digital_sales_amount_mismatch",
        message: expired
          ? "有効期限が切れた見積の改訂では有効期限を延長できません。新しい見積として作成してください。"
          : sale
          ? "手入力した販売金額には、発行する見積書の所属会社の担当者または原反マスター管理者の承認が必要です。このアカウントには承認権限がないため、もう一度発行しても拒否されます。所属会社の担当者に発行を依頼するか、販売金額を自動計算に戻してください。"
          : "見積書の販売明細・端数調整と合計金額が一致しません。明細を確認するか、再計算してから発行してください。",
        fields: mismatched,
      }, { status: 409 });
    }
    if (original) {
      const { pricePerPiece, subtotal, tax, grandTotal } = original;
      Object.assign(input, { pricePerPiece, subtotal, tax, grandTotal });
      Object.assign(input.payload, issuedDigitalSalesDisplay(original), { revisionOf: original.quotationNumber });
    }
    input.payload.digitalSalePricing = {
      pricePerPiece: input.pricePerPiece,
      subtotal: input.subtotal,
      tax: input.tax,
      grandTotal: input.grandTotal,
      ...(original
        ? { source: "issued_quote", quotationNumber: original.quotationNumber, validUntil: original.validUntil.slice(0, 10) }
        : { approvedBy: user.id, ...approval }),
    };
  } else {
    const { pricePerPiece, subtotal, tax, grandTotal } = quotation.display;
    Object.assign(input, { pricePerPiece, subtotal, tax, grandTotal });
    Object.assign(input.payload, lines);
  }
  const profitAudit = serverProfitAudit(input, result);
  input.quantity = result.quantity;
  input.filmOrderLengthM = result.film.orderLengthM;
  input.filmMeterPrice = result.film.unitPrice;
  input.filmCostPerPiece = result.costPerPieceComponents.film;
  input.payload = {
    ...input.payload,
    quantity: input.quantity,
    filmOrderLengthM: input.filmOrderLengthM,
    calculationRequest: request,
    digitalFilmPricing: { ...pricing, pricesHash, verifiedAt: new Date().toISOString() },
    filmMeterPrice: input.filmMeterPrice,
    filmCostPerPiece: input.filmCostPerPiece,
    profitAudit,
    calculationChecklistSnapshot: {
      ...checklist,
      film: result.film,
      parameters: { ...checklist.parameters, filmUnitPrices: request.parameters?.filmUnitPrices },
    },
  };
  return null;
}

/** 이익 기록은 클라이언트 값을 믿지 않고 서버 계산 원가와 확정된 판매 금액으로 만든다. */
function serverProfitAudit(input: QuotationRecordInput, result: CostResult) {
  const quantity = D(result.quantity);
  const cost = result.costPerPieceComponents;
  const fillingCost = D(cost.variableProcessing).plus(cost.fixedLot);
  const totalCost = fillingCost.plus(cost.bulk).plus(cost.film)
    .plus(D(result.setupCostUnit).times(result.setupQuantity).div(quantity))
    .plus(D(result.copperPlateCost).div(quantity))
    .plus(D(result.customCharge).div(quantity));
  const revenue = parseSalesDisplay(input.subtotal) ?? D(0);
  const price = revenue.div(quantity);
  const profit = price.minus(totalCost);
  const margin = price.gt(0) ? profit.div(price) : D(0);
  const targetMargin = D(input.targetMargin);
  const adjustment = input.payload.adjustmentDisplay;
  return {
    basis: "displayed-subtotal",
    printingMethod: result.printingMethod,
    quantity: result.quantity,
    fillingCostPerPiece: fillingCost.toString(),
    filmCostPerPiece: cost.film,
    copperPlateCostPerPiece: result.copperPlateCostPerPiece,
    customLotCost: result.customCharge,
    setupCost: result.setupCostUnit,
    setupQuantity: result.setupQuantity,
    totalCostPerPiece: totalCost.toString(),
    proposedPricePerPiece: price.toString(),
    linePricePerPiece: String(input.pricePerPiece),
    adjustment: typeof adjustment === "string" && adjustment !== "-" ? adjustment : "0",
    profitPerPiece: profit.toString(),
    profitMarginRate: margin.toString(),
    profitMarginPercent: margin.times(100).toString(),
    markupRate: (totalCost.gt(0) ? profit.div(totalCost) : D(0)).toString(),
    targetMarginRate: targetMargin.toString(),
    targetMarginPercent: targetMargin.times(100).toString(),
    copperTargetMarginRate: COPPER_TARGET_MARGIN_RATE.toString(),
    totalRevenue: revenue.toString(),
    totalProfit: revenue.minus(totalCost.times(quantity)).toString(),
    recordedAt: new Date().toISOString(),
  };
}

function isGravureIssuance(input: QuotationRecordInput): boolean {
  const request = input.payload.calculationRequest as CalculationInput | undefined;
  return input.payload.pricingSnapshot != null
    || request?.printingMethod === "gravure"
    || input.payload.printingMethod === "gravure"
    || input.calculationVersion === GRAVURE_MASTER_CALCULATION_VERSION;
}

function isPersistedLegacyGravureRecord(existing: QuotationRecord | null): existing is QuotationRecord {
  if (!existing) return false;
  const request = existing.payload.calculationRequest as CalculationInput | undefined;
  const storedVersion = request && typeof request === "object"
    ? (request as { audit?: { calculationVersion?: unknown } }).audit?.calculationVersion
    : undefined;
  return request?.printingMethod === "gravure"
    && typeof storedVersion === "string"
    && storedVersion !== GRAVURE_MASTER_CALCULATION_VERSION;
}

function applyPersistedLegacyIssuance(input: QuotationRecordInput, existing: QuotationRecord): void {
  const submitted = input.payload as Record<string, unknown>;
  const persisted = existing.payload as Record<string, unknown>;
  const preserved = Object.fromEntries([
    "customerName", "customerCode", "customerContact", "customerPostalCode",
    "customerAddress", "customerTelephone", "customerFax", "customerEmail",
  ].map((field) => [field, submitted[field] ?? persisted[field]]).filter(([, value]) => typeof value === "string"));
  input.quantity = existing.quantity;
  input.filmCostPerPiece = existing.filmCostPerPiece;
  input.filmMeterPrice = existing.filmMeterPrice;
  input.filmOrderLengthM = existing.filmOrderLengthM;
  input.calculationVersion = existing.calculationVersion;
  input.resultHash = existing.resultHash;
  input.payload = { ...persisted, ...preserved };
}

type SnapshotIssuanceOutcome =
  | { kind: "issued"; snapshotId: string }
  | { kind: "not_applicable" }
  | { kind: "rejected"; status: number; error: string; message: string; fields?: string[] };

const historicalValidityMismatch = {
  kind: "rejected", status: 409, error: "historical_price_validity_mismatch",
  message: "過去価格を引き継ぐ場合は元の有効期限を確認してください。期限を延長するには現行マスターで再計算してください。",
} as const;

/**
 * Compares the client-submitted gravure sales lines and totals with the server
 * recalculation from the verified snapshot and target margin. Returns the
 * mismatching field names (empty when every submitted value matches).
 * Every field is required: the issued PDF is rendered by the client from these
 * values, so an omitted field would let the stored server value and the PDF
 * diverge (review-final M-1 gap). Missing or empty fields count as mismatches.
 */
function mismatchedSalesFields(
  input: QuotationRecordInput,
  display: NonNullable<ReturnType<typeof calculateAutomaticQuotation>>["display"],
): string[] {
  const submitted = input.payload as Record<string, unknown>;
  const mismatched: string[] = [];
  const compare = (field: string, raw: unknown, expected: string) => {
    const value = typeof raw === "string" ? parseDecimal(raw.trim()) : parseDecimal(raw);
    if (!value || !value.eq(D(expected))) mismatched.push(field);
  };
  for (const [field, key] of GRAVURE_SALES_LINE_FIELDS) compare(field, submitted[field], display[key]);
  compare("copperColorCount", submitted.copperColorCount, display.copperColorCount);
  compare("pricePerPieceDisplay", submitted.pricePerPieceDisplay, display.pricePerPiece);
  compare("subtotalDisplay", submitted.subtotalDisplay, display.subtotal);
  compare("taxDisplay", submitted.taxDisplay, display.tax);
  compare("grandTotalDisplay", submitted.grandTotalDisplay, display.grandTotal);
  compare("pricePerPiece", input.pricePerPiece, display.pricePerPiece);
  compare("subtotal", input.subtotal, display.subtotal);
  compare("tax", input.tax, display.tax);
  compare("grandTotal", input.grandTotal, display.grandTotal);
  const adjustment = submitted.adjustmentDisplay;
  if (adjustment !== "-") {
    const value = parseDecimal(adjustment);
    if (!value || !value.eq(0)) mismatched.push("adjustmentDisplay");
  }
  return mismatched;
}

async function applySnapshotAuthoritativeIssuance(
  input: QuotationRecordInput,
  revision: Awaited<ReturnType<typeof getIssuedGravureQuotation>>,
): Promise<SnapshotIssuanceOutcome> {
  const reference = input.payload.pricingSnapshot as {
    id?: unknown;
    sha256?: unknown;
    publicProjection?: unknown;
  } | undefined;
  if (!reference || typeof reference.id !== "string" || typeof reference.sha256 !== "string") return { kind: "not_applicable" };
  const verified = await verifyGravureSnapshotIssuance({
    snapshotId: reference.id,
    snapshotSha256: reference.sha256,
    publicProjection: reference.publicProjection,
  });
  if (input.resultHash !== verified.result.audit.resultJsonSha256) return { kind: "not_applicable" };
  if (!verified.result.sellingPrices.some(({ margin }) => decimalEquals(margin, input.targetMargin))) {
    return {
      kind: "rejected",
      status: 409,
      error: "target_margin_not_calculated",
      message: "選択した目標利益率はサーバー計算に含まれていません。シミュレーターで「選択したプランを再計算」を実行してから見積書を作成してください。",
    };
  }
  const quotation = calculateAutomaticQuotation(verified.result, input.targetMargin, input.taxRatePercent);
  if (!quotation) return { kind: "not_applicable" };
  // M-1: グラビアの販売ラインは検証済み原価スナップショットと目標利益率からサーバーが再計算する。
  // クライアントの値が一致しなければ発行しない（PDFと保存値の不一致を防ぐ）。
  const mismatched = mismatchedSalesFields(input, quotation.display);
  if (mismatched.length > 0) {
    return {
      kind: "rejected",
      status: 409,
      error: "sales_lines_mismatch",
      message: "見積書の単価・金額がサーバーの自動計算（目標利益率・銅版/カスタム原価＋10%）と一致しません。手入力した単価を自動計算に戻すか、シミュレーターで再計算してから発行してください。",
      fields: mismatched,
    };
  }
  if (revision) {
    const original = revision.record;
    const originalValidity = original.validUntil.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(originalValidity)) return historicalValidityMismatch;
    if (input.validUntil > originalValidity) {
      const originalSnapshot = original.payload.pricingSnapshot as { id?: unknown } | undefined;
      // A fresh revision may produce the same result hash when the sales price is unchanged.
      if (verified.snapshot.id === originalSnapshot?.id || !(Date.parse(verified.snapshot.createdAt) > Date.parse(revision.issuedAt))
        || !(await hasCurrentGravureSnapshotMasters(verified.snapshot))) return historicalValidityMismatch;
    } else if (!canReuseQuotationValidity(input, originalValidity)) {
      return historicalValidityMismatch;
    }
  }

  // Keep the server calculation authoritative and preserve the document's editable sales lines separately.
  const submitted = input.payload as Record<string, unknown>;
  const preserved = Object.fromEntries([
    "customerName", "customerCode", "customerContact", "customerPostalCode",
    "customerAddress", "customerTelephone", "customerFax", "customerEmail",
  ].map((field) => [field, submitted[field]]).filter(([, value]) => typeof value === "string"));
  const display = quotation.display;
  const salesLines = Object.fromEntries(GRAVURE_SALES_LINE_FIELDS.map(([field, key]) => [field, display[key]]));
  input.quantity = verified.result.quantity;
  input.fillingCostPerPiece = quotation.processingCostPerPiece.toString();
  input.filmCostPerPiece = verified.result.costPerPieceComponents.film;
  input.filmMeterPrice = verified.result.film.unitPrice;
  input.filmOrderLengthM = verified.result.film.orderLengthM;
  input.calculationVersion = GRAVURE_MASTER_CALCULATION_VERSION;
  input.resultHash = verified.result.audit.resultJsonSha256;
  input.pricePerPiece = display.pricePerPiece;
  input.subtotal = display.subtotal;
  input.tax = display.tax;
  input.grandTotal = display.grandTotal;
  input.payload = {
    ...verified.snapshot.canonicalPublicProjection,
    ...preserved,
    ...salesLines,
    ...(revision ? { revisionOf: revision.record.quotationNumber } : {}),
    ...(Array.isArray(submitted.skuNames) && submitted.skuNames.every((name) => typeof name === "string")
      ? { skuNames: submitted.skuNames }
      : {}),
    targetMargin: quotation.margin.toString(),
    fillingCostPerPiece: input.fillingCostPerPiece,
    pricingFillingCostPerPiece: quotation.pricingFillingCostPerPiece.toString(),
    bulkCostPerPiece: quotation.bulkCostPerPiece.toString(),
    copperPlateCostPerPiece: verified.result.copperPlateCostPerPiece,
    copperPlateCostYen: verified.result.copperPlateCost,
    copperColorCount: display.copperColorCount,
    customLotCost: quotation.customLotCost.toString(),
    customQuantity: display.customQuantity,
    setupCost: quotation.setupCost.toString(),
    setupQuantity: quotation.setupQuantity.toString(),
    adjustmentDisplay: "-",
    pricePerPieceDisplay: display.pricePerPiece,
    subtotalDisplay: display.subtotal,
    taxDisplay: display.tax,
    grandTotalDisplay: display.grandTotal,
    gravureMarginBase: quotation.gravureMargin ? {
      processingCostTotal: quotation.gravureMargin.processingCostTotal.toString(),
      filmCostTotal: quotation.gravureMargin.filmCostTotal.toString(),
      baseCostTotal: quotation.gravureMargin.baseCostTotal.toString(),
      salesTotal: quotation.gravureMargin.salesTotal.toString(),
      actualMargin: quotation.gravureMargin.actualMargin.toString(),
    } : undefined,
    pricingSnapshot: {
      id: verified.snapshot.id,
      sha256: verified.snapshot.snapshotSha256,
      publicProjection: verified.snapshot.canonicalPublicProjection,
      publicProjectionHash: verified.snapshot.publicProjectionSha256,
    },
  };
  return { kind: "issued", snapshotId: verified.snapshot.id };
}

export async function GET(request: Request): Promise<NextResponse> {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });
  const url = new URL(request.url);
  try {
    const records = await listQuotations({
      q: url.searchParams.get("q") ?? "",
      status: url.searchParams.get("status") ?? "all",
      limit: Number(url.searchParams.get("limit") ?? 100),
      creatorId: url.searchParams.has("creatorId") ? Number(url.searchParams.get("creatorId")) : undefined,
    });
    const visibleRecords = records.filter((record) => canReadQuotation(user, record));
    return NextResponse.json({ records: visibleRecords });
  } catch {
    return NextResponse.json({ error: "quotation_list_failed" }, { status: 500 });
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });
    const contentType = request.headers.get("content-type") ?? "";
    const jsonIssuance = contentType.toLowerCase().includes("application/json");
    let pdfData: Buffer | null = null;
    let rawPayload: unknown;
    if (jsonIssuance) {
      rawPayload = await request.json();
    } else {
      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return NextResponse.json({
          error: "canonical_pdf_required",
          message: "発行にはA4 PDF（10MB以内）を含めて送信してください。",
        }, { status: 400 });
      }
      const pdfBlob = formData.get("pdf");
      if (!(pdfBlob instanceof File)) {
        return NextResponse.json({
          error: "pdf_required",
          message: "発行にはA4 PDF（10MB以内）を添付してください。",
        }, { status: 400 });
      }
      if (pdfBlob.size > MAX_QUOTATION_PDF_BYTES) {
        return NextResponse.json({
          error: "pdf_too_large",
          message: "PDFが大きすぎます。10MB以内のPDFを添付してください。",
        }, { status: 413 });
      }
      pdfData = Buffer.from(await pdfBlob.arrayBuffer());
      if (!pdfData.subarray(0, 5).equals(Buffer.from("%PDF-")) || pdfData.length > MAX_QUOTATION_PDF_BYTES) {
        return NextResponse.json({
          error: "invalid_pdf",
          message: "PDFが不正です。A4形式のPDF（10MB以内）を添付してください。",
        }, { status: 400 });
      }
      try {
        rawPayload = JSON.parse(String(formData.get("payload") ?? ""));
      } catch {
        return NextResponse.json({ error: "invalid_quotation" }, { status: 400 });
      }
    }
    const input = validateQuotationInput(rawPayload);
    if (!input) return NextResponse.json({ error: "invalid_quotation" }, { status: 400 });
    const digitalApprovals = { film: input.payload.digitalFilmPriceApproval, sale: input.payload.digitalSalePriceApproval };
    delete input.payload.digitalFilmPriceApproval;
    delete input.payload.digitalSalePriceApproval;
    delete input.payload.digitalFilmPricing;
    delete input.payload.digitalSalePricing;
    delete input.payload.profitAudit;
    const existing = await getQuotationByNumber(input.quotationNumber);
    if (existing && !canMutateQuotation(user, existing)) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    let verifiedGravureSnapshotId: string | undefined;
    if (isGravureIssuance(input)) {
      if (!isGravureSnapshotIssuanceEnabled()) {
        return NextResponse.json({ error: "gravure_snapshot_issuance_disabled" }, { status: 503 });
      }
      let revision: Awaited<ReturnType<typeof getIssuedGravureQuotation>> = null;
      try {
        const reference = input.payload.revisionOf;
        if (reference != null && reference !== "") {
          revision = typeof reference === "string" ? await getIssuedGravureQuotation(reference, user) : null;
          if (!revision) {
            return NextResponse.json({
              error: "gravure_revision_original_not_found",
              message: "修正元の発行済みグラビア見積を確認できません。履歴から復元してください。",
            }, { status: 409 });
          }
        }
        const outcome = await applySnapshotAuthoritativeIssuance(input, revision);
        if (outcome.kind === "rejected") {
          return NextResponse.json({
            error: outcome.error,
            message: outcome.message,
            ...(outcome.fields ? { fields: outcome.fields } : {}),
          }, { status: outcome.status });
        }
        if (outcome.kind === "issued") verifiedGravureSnapshotId = outcome.snapshotId;
      } catch (error) {
        if (error instanceof GravureDurableDatabaseRequiredError) {
          return NextResponse.json({ error: "gravure_master_unavailable" }, { status: 503 });
        }
        if (error instanceof GravureInfrastructureError) {
          return NextResponse.json({ error: "gravure_master_unavailable" }, { status: 503 });
        }
        return NextResponse.json({ error: "pricing_snapshot_invalid" }, { status: 400 });
      }
      const persistedLegacy = !verifiedGravureSnapshotId && isPersistedLegacyGravureRecord(existing);
      if (persistedLegacy) {
        if (revision && !canReuseQuotationValidity(input, revision.record.validUntil)) {
          return NextResponse.json({
            error: historicalValidityMismatch.error, message: historicalValidityMismatch.message,
          }, { status: historicalValidityMismatch.status });
        }
        applyPersistedLegacyIssuance(input, existing);
        if (revision) input.payload.revisionOf = revision.record.quotationNumber;
      }
      if (!verifiedGravureSnapshotId && !persistedLegacy) {
        return NextResponse.json({
          error: "pricing_snapshot_required",
          message: "グラビア見積の発行には、サーバーで再計算した価格スナップショットが必要です。シミュレーターで再計算してから見積書を作成してください。",
        }, { status: 400 });
      }
      if (!verifiedGravureSnapshotId && !verifySimulatorCalculation(input, input.payload.calculationRequest)) {
        return invalidCalculationProvenance();
      }
    } else {
      const rejected = await verifyDigitalIssuance(input, user, digitalApprovals, existing);
      if (rejected) return rejected;
    }
    input.payload.quantity = input.quantity;
    // 発行には顧客の必須情報（会社名・郵便番号・電話番号・住所・メール）が必要。
    const payload = input.payload as Record<string, unknown>;
    const customerEmail = typeof payload.customerEmail === "string" ? payload.customerEmail.trim() : "";
    const customerEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const missingIssueFields = [
      !input.customerName.trim() && "customerName",
      !(typeof payload.customerPostalCode === "string" && payload.customerPostalCode.trim()) && "customerPostalCode",
      !(typeof payload.customerTelephone === "string" && payload.customerTelephone.trim()) && "customerTelephone",
      !(typeof payload.customerAddress === "string" && payload.customerAddress.trim()) && "customerAddress",
      !customerEmail && "customerEmail",
    ].filter(Boolean) as string[];
    if (missingIssueFields.length > 0) {
      return NextResponse.json({ error: "issue_fields_required", missing: missingIssueFields }, { status: 400 });
    }
    if (!customerEmailPattern.test(customerEmail)) {
      return NextResponse.json({ error: "invalid_customer_email" }, { status: 400 });
    }
    // 발행 시 金井貿易→セブン化學 필름 견적서를 자동 생성해 payload에 포함
    const filmQuotation = buildFilmQuotationFromRecord({
      quotationNumber: input.quotationNumber,
      customerName: input.customerName,
      issueDate: input.issueDate,
      validUntil: input.validUntil,
      productName: input.productName,
      quantity: input.quantity,
      payload: input.payload,
    });
    if (filmQuotation) {
      input.payload = { ...input.payload, filmQuotation };
    }
    const snapshot = readCalculationChecklistSnapshot(input.payload.calculationChecklistSnapshot);
    if (!pdfData) {
      return NextResponse.json({
        error: "canonical_pdf_required",
        message: "発行にはA4 PDF（10MB以内）を含めて送信してください。",
      }, { status: 400 });
    }
    const fileName = buildQuotationPdfFileName({
      issueDate: input.issueDate,
      productName: input.productName,
      customerName: input.customerName,
    });
    const issued = await saveIssuedQuotation(
      input,
      user.id,
      user.role,
      pdfData,
      fileName,
      snapshot,
      verifiedGravureSnapshotId,
    );
    return NextResponse.json({
      record: issued.record,
      created: issued.created,
      pdf: { saved: true, sha256: issued.pdfSha256, size: pdfData.byteLength },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof QuotationHistoricalPriceValidityError) {
      const { error: code, message, status } = historicalValidityMismatch;
      return NextResponse.json({ error: code, message }, { status });
    }
    if (error instanceof UnresolvedQuotationOwnerError) {
      return NextResponse.json({
        error: "unresolved_quote_owner",
        message: "作成者の会社ドメインを解決できないため、見積書を発行できません。",
      }, { status: 409 });
    }
    if (error instanceof QuotationOwnerPrefixMismatchError) {
      return NextResponse.json({ error: "quotation_owner_prefix_mismatch" }, { status: 400 });
    }
    if (error instanceof QuotationOwnershipConflictError) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    if (error instanceof QuotationActionForbiddenError) {
      return NextResponse.json({ error: "owner_action_forbidden" }, { status: 403 });
    }
    if (error instanceof QuotationCanonicalPdfExistsError) {
      return NextResponse.json({
        error: "canonical_pdf_already_exists",
        message: "この見積番号のPDFは既に確定しています。修正見積は別の見積番号で発行してください。",
      }, { status: 409 });
    }
    if (error instanceof InvalidQuotationPdfError) {
      return NextResponse.json({ error: "invalid_pdf", message: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: "quotation_save_failed" }, { status: 500 });
  }
}
