import { D, Decimal, parseDecimal, roundUp1 } from "./decimal";
import { DEFAULT_FILM_COMPOSITION } from "./quotation-shared";
import { BULK_SELLING_MARKUP, calculateCustomQuotationTotal, COPPER_SELLING_MARKUP } from "./quotation-pricing";
import type { QuotationRecord } from "./quotation-shared";

const storedNumber = (value: unknown): Decimal => {
  if (typeof value === "string") return parseDecimal(value) ?? D(0);
  return typeof value === "number" && Number.isFinite(value) ? D(value) : D(0);
};

const editedNumber = (value: unknown): Decimal | null => {
  if (typeof value === "number") return Number.isFinite(value) ? D(value) : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  return parseDecimal(value);
};

const positiveNumber = (value: unknown): Decimal | null => {
  const numeric = editedNumber(value);
  return numeric && numeric.gt(0) ? numeric : null;
};

const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" && value.trim() !== "" ? value : fallback;

// 見積書の容量単価（500m未満=480 / 500-999m=450 / 1000-1499m=410 / 1500m以上=380）。
// 表示snapshotを持たない旧レコードの明細復元にのみ使う。
function legacyRecommendedFilmMeterUnit(value: unknown): Decimal | null {
  const length = editedNumber(value);
  if (!length) return null;
  if (length.gte(1500)) return D(380);
  if (length.gte(1000)) return D(410);
  if (length.gte(500)) return D(450);
  return D(480);
}

export function filmCompositionOf(record: QuotationRecord): string {
  return text(record.payload.filmComposition, DEFAULT_FILM_COMPOSITION);
}

export function printingMethodOf(record: QuotationRecord): "digital" | "gravure" {
  const value = text(record.payload.printingMethod, "digital");
  return value === "gravure" ? "gravure" : "digital";
}

export function quotationRevisionPayload(record: QuotationRecord, now = new Date()): Record<string, unknown> {
  const japan = { timeZone: "Asia/Tokyo" };
  const issueDate = now.toLocaleString("sv-SE", japan);
  const originalValidity = record.validUntil.slice(0, 10);
  const keepDigitalValidity = printingMethodOf(record) === "digital" && Boolean(record.resultHash)
    && /^\d{4}-\d{2}-\d{2}$/.test(originalValidity) && originalValidity >= issueDate.slice(0, 10);
  const validUntil = keepDigitalValidity ? originalValidity
    : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toLocaleDateString("sv-SE", japan);
  const restored: Record<string, unknown> = {
    customerName: record.customerName,
    customerContact: record.customerContact,
    productName: record.productName,
    sizeSummary: record.sizeSummary,
    quantity: record.quantity,
    fillingCostPerPiece: record.fillingCostPerPiece,
    filmCostPerPiece: record.filmCostPerPiece,
    filmMeterPrice: record.filmMeterPrice,
    filmOrderLengthM: record.filmOrderLengthM,
    taxRatePercent: record.taxRatePercent,
    deliveryDate: record.deliveryDate,
    paymentTerms: record.paymentTerms,
    notes: record.notes,
    calculationVersion: record.calculationVersion,
    resultHash: record.resultHash,
    subtotalDisplay: record.subtotal,
    taxDisplay: record.tax,
    grandTotalDisplay: record.grandTotal,
    ...record.payload,
    targetMargin: record.targetMargin,
    revisionOf: record.quotationNumber,
    issueDate,
    validUntil,
  };
  // 発行済みPDFは不変。修正見積には新しい見積番号を割り当てる。
  delete restored.quotationNumber;
  return restored;
}

export function analyzeQuotation(record: QuotationRecord) {
  const payload = record.payload;
  const quantity = storedNumber(payload.quantity ?? record.quantity);
  const fillingCostUnit = storedNumber(payload.fillingCostPerPiece ?? record.fillingCostPerPiece);
  // 충진·가공 원가를「파우치 가공비（変動＋固定）」와「バルク費用」으로 분해한다.
  // 계산 체크리스트 스냅샷에 구성요소가 저장되어 있을 때만 분해하고, 구 레코드는 통합값을 유지한다.
  const checklistCostBreakdown = (() => {
    const snapshot = payload.calculationChecklistSnapshot;
    if (!snapshot || typeof snapshot !== "object") return null;
    const costs = snapshot as { bulkCost?: unknown; variableProcessingTotal?: unknown; fixedLotCost?: unknown };
    const bulk = editedNumber(costs.bulkCost);
    const variable = editedNumber(costs.variableProcessingTotal);
    const fixed = editedNumber(costs.fixedLotCost);
    if (!bulk || !variable || !fixed || !quantity.gt(0)) return null;
    return { bulk, processing: { variable, fixed } };
  })();
  // 신규 형식: 견적서에서 バルクを別ライン로 분리(payload.bulkCostPerPiece 보유).
  const payloadBulkCost = editedNumber(payload.bulkCostPerPiece);
  // bulkCostPerPiece는 이미 1매당 원가이므로 수량으로 나누지 않는다.
  const separatedBulkCostUnit = payloadBulkCost ?? null;
  // 견적 초안과 동일하게 매수당 소수 1자리 올림 후 합산해 분해합계＝통합원가가 되게 한다.
  const snapshotProcessingCostUnit = checklistCostBreakdown
    ? roundUp1(checklistCostBreakdown.processing.variable.div(quantity))
      .plus(roundUp1(checklistCostBreakdown.processing.fixed.div(quantity)))
    : D(0);
  const snapshotBulkCostUnit = checklistCostBreakdown ? roundUp1(checklistCostBreakdown.bulk.div(quantity)) : D(0);
  const hasSeparatedBulkLine = separatedBulkCostUnit !== null;
  const processingCostUnit = hasSeparatedBulkLine ? fillingCostUnit : snapshotProcessingCostUnit;
  const bulkCostUnit = separatedBulkCostUnit ?? snapshotBulkCostUnit;
  const filmCostUnit = storedNumber(payload.filmCostPerPiece ?? record.filmCostPerPiece);
  const storedCopperCostTotal = storedNumber(payload.copperPlateCostYen);
  const storedCopperCostUnit = storedNumber(payload.copperPlateCostPerPiece);
  const copperCostUnit = storedCopperCostTotal.gt(0) && quantity.gt(0)
    ? storedCopperCostTotal.div(quantity)
    : storedCopperCostUnit;
  const copperCostTotal = storedCopperCostTotal.gt(0)
    ? storedCopperCostTotal
    : copperCostUnit.times(quantity);
  const customLotCost = storedNumber(payload.customLotCost);
  const customQuantity = positiveNumber(payload.customQuantity) ?? D(1);
  const customCostUnit = customLotCost.div(quantity);
  const setupLotCost = storedNumber(payload.setupCost);
  const setupQuantity = positiveNumber(payload.setupQuantity) ?? D(1);
  const setupCostTotal = setupLotCost.times(setupQuantity);
  const setupCostUnit = setupCostTotal.div(quantity);
  const setupCostPerSetup = setupLotCost;
  const costUnit = fillingCostUnit
    .plus(separatedBulkCostUnit ?? D(0))
    .plus(filmCostUnit)
    .plus(copperCostUnit)
    .plus(setupCostUnit)
    .plus(customCostUnit);

  const targetMargin = positiveNumber(payload.targetMargin ?? record.targetMargin) ?? D(0);
  const marginDivider = D(1).minus(targetMargin.lt(1) ? targetMargin : D(0));
  const copperColorCount = positiveNumber(payload.copperColorCount);
  // 신규 견적은「1연 기준 원가×연결수×(1+가산율)」을 가격 기준으로 저장한다.
  // pricingFillingCostPerPiece가 있으면 그것을 우선 사용해 이력 분석이 견적 페이지와 일치하게 한다.
  const pricingFillingCostUnit = editedNumber(payload.pricingFillingCostPerPiece);
  const targetFillingUnit = (pricingFillingCostUnit ?? fillingCostUnit).div(marginDivider);
  const targetFilmUnit = filmCostUnit.div(marginDivider);
  const targetCopperTotal = copperCostTotal.times(COPPER_SELLING_MARKUP);
  const targetCopperColorUnit = copperColorCount && copperColorCount.gt(0)
    ? targetCopperTotal.div(copperColorCount).toDecimalPlaces(0, Decimal.ROUND_CEIL)
    : D(0);
  const targetCopperUnit = quantity.gt(0)
    ? targetCopperColorUnit.times(copperColorCount ?? D(0)).div(quantity)
    : D(0);
  // ⑤カスタム費用は原価＋10%（目標利益率とは独立）。
  const targetCustomSaleTotal = calculateCustomQuotationTotal(customLotCost);
  const targetCustomUnit = customQuantity.gt(0) ? targetCustomSaleTotal.div(customQuantity) : D(0);
  const targetCustomSalePerPiece = quantity.gt(0) ? targetCustomSaleTotal.div(quantity) : D(0);
  const targetSetupSaleTotal = Decimal.max(
    setupLotCost.times(setupQuantity).div(marginDivider).toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
    D(0),
  );
  const targetBulkSalePerPiece = separatedBulkCostUnit
    ? separatedBulkCostUnit.times(BULK_SELLING_MARKUP)
    : D(0);
  const targetSetupSalePerPiece = quantity.gt(0) ? targetSetupSaleTotal.div(quantity) : D(0);
  const targetSetupSalePerSetup = setupQuantity.gt(0) ? targetSetupSaleTotal.div(setupQuantity) : D(0);

  // record側の単価・合計は保存時に見積書表示値として確定しているため、
  // 旧payload（表示snapshotがない履歴）でも必ずrecord値をfallbackにする。
  const sellingUnit = editedNumber(payload.pricePerPieceDisplay)
    ?? editedNumber(record.pricePerPiece)
    ?? targetFillingUnit
      .plus(targetBulkSalePerPiece)
      .plus(targetFilmUnit)
      .plus(targetCopperUnit)
      .plus(targetSetupSalePerPiece)
      .plus(targetCustomSalePerPiece);

  const displayedFilmMeterUnit = editedNumber(payload.filmUnitDisplay)
    ?? legacyRecommendedFilmMeterUnit(payload.filmOrderLengthM ?? record.filmOrderLengthM);
  const filmOrderLength = storedNumber(payload.filmOrderLengthM ?? record.filmOrderLengthM);
  const legacyFilmAmount = displayedFilmMeterUnit && filmOrderLength.gt(0)
    ? displayedFilmMeterUnit.times(filmOrderLength)
    : null;
  const legacyFillingAmount = legacyFilmAmount
    ? Decimal.max(sellingUnit.times(quantity).minus(legacyFilmAmount), D(0))
    : null;

  const fillingUnit = editedNumber(payload.fillingUnitDisplay)
    ?? (legacyFillingAmount && quantity.gt(0) ? legacyFillingAmount.div(quantity) : targetFillingUnit);
  const filmUnit = editedNumber(payload.filmPouchUnitDisplay)
    ?? (legacyFilmAmount && quantity.gt(0) ? legacyFilmAmount.div(quantity) : targetFilmUnit);
  const displayedCopperAmount = editedNumber(payload.copperAmountDisplay);
  const displayedCopperUnit = editedNumber(payload.copperUnitDisplay);
  // copperUnitDisplay は新版では色単価。旧データはパウチ単価として扱う。
  const automaticCopperAmount = targetCopperColorUnit.times(copperColorCount ?? D(0));
  const fallbackCopperColorUnit = copperColorCount && copperColorCount.gt(0)
    ? automaticCopperAmount.div(copperColorCount).toDecimalPlaces(0, Decimal.ROUND_CEIL)
    : null;
  const copperColorUnit = displayedCopperUnit
    ?? (displayedCopperAmount && copperColorCount && copperColorCount.gt(0)
      ? displayedCopperAmount.div(copperColorCount).toDecimalPlaces(0, Decimal.ROUND_CEIL)
      : fallbackCopperColorUnit);
  const copperAmount = displayedCopperAmount
    ?? (copperColorUnit && copperColorCount ? copperColorUnit.times(copperColorCount) : automaticCopperAmount);
  const copperUnit = displayedCopperUnit && !copperColorCount
    ? displayedCopperUnit
    : quantity.gt(0) ? copperAmount.div(quantity) : D(0);
  const customUnit = editedNumber(payload.customUnitDisplay)
    ?? targetCustomUnit;
  const customAmount = editedNumber(payload.customAmountDisplay) ?? customUnit.times(customQuantity);
  const setupUnit = editedNumber(payload.setupUnitDisplay) ?? targetSetupSalePerSetup;
  const setupAmount = editedNumber(payload.setupAmountDisplay) ?? setupUnit.times(setupQuantity);
  const bulkCostTotal = bulkCostUnit.times(quantity);
  const displayedBulkUnit = editedNumber(payload.bulkUnitDisplay);
  const displayedBulkAmount = editedNumber(payload.bulkAmountDisplay);
  const bulkUsage = editedNumber((payload.calculationChecklistSnapshot as { bulkUsageMl?: unknown } | null | undefined)?.bulkUsageMl)
    ?? (displayedBulkUnit && displayedBulkUnit.gt(0) && displayedBulkAmount
      ? displayedBulkAmount.div(displayedBulkUnit)
      : D(0));
  // 신규 견적은 バルク原価×1.4を別ライン金額とし、単価は使用量(g)基準で表示する。
  // 旧payloadは表示overrideを優先し、blankの場合はquote側の自動金額と一致させる。
  const bulkUnit = displayedBulkUnit
    ?? (separatedBulkCostUnit && bulkUsage.gt(0)
      ? bulkCostTotal.times(BULK_SELLING_MARKUP).div(bulkUsage).toDecimalPlaces(1, Decimal.ROUND_UP)
      : D(0));
  const bulkAmount = displayedBulkAmount
    ?? (separatedBulkCostUnit ? bulkCostTotal.times(BULK_SELLING_MARKUP) : D(0));
  const bulkCostPerGram = bulkUsage.gt(0) ? bulkCostTotal.div(bulkUsage) : D(0);
  const profitUnit = sellingUnit.minus(costUnit);
  const profitRate = sellingUnit.gt(0) ? profitUnit.div(sellingUnit).times(100) : D(0);
  const markupRate = costUnit.gt(0) ? profitUnit.div(costUnit).times(100) : D(0);
  const totalRevenue = sellingUnit.times(quantity);
  const totalProfit = profitUnit.times(quantity);

  const beforeAdjustment = sellingUnit.times(quantity);
  const automaticSubtotal = beforeAdjustment.floor();
  const adjustmentText = payload.adjustmentDisplay;
  const adjustment = adjustmentText === "-"
    ? D(0)
    : editedNumber(payload.adjustmentDisplay) ?? automaticSubtotal.minus(beforeAdjustment);
  const subtotal = editedNumber(payload.subtotalDisplay)
    ?? editedNumber(record.subtotal)
    ?? automaticSubtotal;
  const taxRate = positiveNumber(payload.taxRatePercent ?? record.taxRatePercent) ?? D(0);
  const tax = editedNumber(payload.taxDisplay)
    ?? editedNumber(record.tax)
    ?? subtotal.times(taxRate.div(100)).toDecimalPlaces(0);
  const grandTotal = editedNumber(payload.grandTotalDisplay)
    ?? editedNumber(record.grandTotal)
    ?? subtotal.plus(tax);

  const storedSellingUnit = storedNumber(record.pricePerPiece);
  const storedCostUnit = storedNumber(record.fillingCostPerPiece)
    .plus(storedNumber(record.payload.bulkCostPerPiece))
    .plus(record.filmCostPerPiece)
    .plus(storedNumber(record.payload.copperPlateCostPerPiece))
    .plus(storedNumber(record.payload.setupCost).times(positiveNumber(record.payload.setupQuantity) ?? D(1)).div(storedNumber(record.payload.quantity || record.quantity)))
    .plus(storedNumber(record.payload.customLotCost).div(storedNumber(record.payload.quantity || record.quantity)));
  const storedProfitUnit = storedSellingUnit.minus(storedCostUnit);
  const storedProfitRate = storedSellingUnit.gt(0) ? storedProfitUnit.div(storedSellingUnit).times(100) : D(0);

  const overrides = [
    "copperUnitDisplay", "copperAmountDisplay",
    "fillingUnitDisplay", "fillingAmountDisplay", "filmUnitDisplay", "filmPouchUnitDisplay",
    "filmAmountDisplay", "adjustmentDisplay", "pricePerPieceDisplay", "subtotalDisplay",
    "taxDisplay", "grandTotalDisplay",
    "customUnitDisplay", "customAmountDisplay",
    "setupUnitDisplay", "setupAmountDisplay",
  ].filter((key) => editedNumber(payload[key]) !== null);

  return {
    quantity,
    fillingCostUnit,
    hasFillingCostBreakdown: checklistCostBreakdown !== null || hasSeparatedBulkLine,
    hasSeparatedBulkLine,
    processingCostUnit,
    bulkCostUnit,
    bulkCostTotal,
    bulkCostPerGram,
    bulkUsage,
    filmCostUnit,
    copperCostUnit,
    customCostUnit,
    customQuantity,
    setupCostUnit,
    setupCostTotal,
    setupCostPerSetup,
    setupQuantity,
    targetSetupSalePerPiece,
    targetSetupSalePerSetup,
    displayedFilmMeterUnit,
    orderPatternCount: storedNumber(payload.orderPatternCount),
    deliverablePatternLengthM: storedNumber(payload.deliverablePatternLengthM),
    recommendedQuantity: storedNumber(payload.recommendedQuantity),
    filmMeterPrice: storedNumber(payload.filmMeterPrice ?? record.filmMeterPrice),
    filmOrderLength,
    costUnit,
    targetMargin,
    targetFillingUnit,
    targetFilmUnit,
    targetCopperUnit,
    targetCopperColorUnit,
    targetCustomUnit,
    targetCustomSalePerPiece,
    fillingUnit,
    bulkUnit,
    bulkAmount,
    setupUnit,
    setupAmount,
    filmUnit,
    copperUnit,
    copperColorUnit: copperColorUnit ?? D(0),
    copperColorCount: copperColorCount ?? D(0),
    copperAmount,
    customUnit,
    customAmount,
    displayedAdjustment: adjustmentText === "-" ? "-" : text(payload.adjustmentDisplay, ""),
    fillingAmount: editedNumber(payload.fillingAmountDisplay)
      ?? legacyFillingAmount
      ?? fillingUnit.times(quantity),
    filmAmount: editedNumber(payload.filmAmountDisplay)
      ?? legacyFilmAmount
      ?? filmUnit.times(quantity),
    sellingUnit,
    profitUnit,
    profitRate,
    markupRate,
    totalRevenue,
    totalProfit,
    adjustment,
    subtotal,
    taxRate,
    tax,
    grandTotal,
    storedSellingUnit,
    storedCostUnit,
    storedProfitUnit,
    storedProfitRate,
    overrideCount: overrides.length,
    overrides,
  };
}
