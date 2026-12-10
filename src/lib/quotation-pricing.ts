import type { CostResult } from "./calculation";
import { CONNECTED_FILLING_SURCHARGE } from "./constants";
import { D, Decimal } from "./decimal";

const FILM_METER_PRICE_MIN = D(380);
const FILM_METER_PRICE_MAX = D(480);
// グラビアの客提示フィルムm単価は基本100〜200円の帯に制限する。
// ただしマスター原価が200円/mを超える場合は原価未満の提示を禁止する。
export const GRAVURE_FILM_METER_PRICE_MIN = D(100);
export const GRAVURE_FILM_METER_PRICE_MAX = D(200);
// ③-2 新規銅版費と⑤カスタム費用は「原価＋10%」で見積る（2026-12 オーナー決定）。
// 旧ルールの銅版1色あたり上限￥38,000とカスタム固定￥300,000は廃止した。
export const COPPER_TARGET_MARGIN_RATE = D("0.10");
export const COPPER_SELLING_MARKUP = D(1).plus(COPPER_TARGET_MARGIN_RATE);
export const CUSTOM_COST_MARKUP_RATE = D("0.10");
export const CUSTOM_SELLING_MARKUP = D(1).plus(CUSTOM_COST_MARKUP_RATE);
export const BULK_SELLING_MARKUP = D("1.4");
// グラビアの目標利益率は ①加工費＋②段取り・清掃費＋③フィルム費用 の原価合計に対し、
// 販売価格基準で「目標以上・目標＋0.1%p以内」に収める。
export const GRAVURE_MARGIN_TOLERANCE = D("0.001");
export const GRAVURE_SALES_LINE_FIELDS = [
  ["fillingUnitDisplay", "fillingUnit"],
  ["fillingAmountDisplay", "fillingAmount"],
  ["bulkUnitDisplay", "bulkUnit"],
  ["bulkAmountDisplay", "bulkAmount"],
  ["setupUnitDisplay", "setupUnit"],
  ["setupAmountDisplay", "setupAmount"],
  ["copperUnitDisplay", "copperColorUnit"],
  ["copperAmountDisplay", "copperAmount"],
  ["customUnitDisplay", "customUnit"],
  ["customAmountDisplay", "customAmount"],
  ["filmUnitDisplay", "filmUnit"],
  ["filmPouchUnitDisplay", "filmPouchUnit"],
  ["filmAmountDisplay", "filmAmount"],
] as const;
export type GravureSalesLineField = (typeof GRAVURE_SALES_LINE_FIELDS)[number][0];

export function quotationLineTotal(lines: {
  fillingAmount: Decimal;
  bulkAmount: Decimal;
  setupAmount: Decimal;
  filmAmount: Decimal;
  copperAmount: Decimal;
  customAmount: Decimal;
}): Decimal {
  return lines.fillingAmount.plus(lines.bulkAmount).plus(lines.setupAmount)
    .plus(lines.filmAmount).plus(lines.copperAmount).plus(lines.customAmount);
}

export function roundQuotationFilmAmount(unit: Decimal, length: Decimal): Decimal {
  return unit.times(length).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

export function quotationSalesTax(subtotal: Decimal, taxRate: Decimal): Decimal {
  return subtotal.times(taxRate).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

export function quotationSubtotalFromGrandTotal(grandTotal: Decimal, taxRate: Decimal): Decimal | null {
  // 税込額から丸めた税額を引き、正引きで入力額を再現できる場合だけ採用する。
  const estimatedSubtotal = grandTotal.div(taxRate.plus(1));
  const subtotal = grandTotal.minus(quotationSalesTax(estimatedSubtotal, taxRate));
  return subtotal.plus(quotationSalesTax(subtotal, taxRate)).eq(grandTotal) ? subtotal : null;
}

const PRICE_STEP = D("0.1");
const MAX_ALLOCATION_STEPS = 200_000;

/** ⑤カスタム費用の見積金額（原価×1.1、円未満切り上げ）。原価0なら0。 */
export function calculateCustomQuotationTotal(customLotCost: Decimal | string | number): Decimal {
  const cost = D(customLotCost);
  if (cost.lte(0)) return D(0);
  return cost.times(CUSTOM_SELLING_MARKUP).toDecimalPlaces(0, Decimal.ROUND_CEIL);
}

const ceilStep = (value: Decimal) => value.div(PRICE_STEP).ceil().times(PRICE_STEP);

export type GravureMarginAllocation = {
  /** ①+②の原価合計（円） */
  processingCostTotal: Decimal;
  /** ③フィルムの原価合計（円） */
  filmCostTotal: Decimal;
  /** ①+②+③の原価合計 */
  baseCostTotal: Decimal;
  /** 原価合計 ÷ (1−目標利益率)（連結加算前） */
  marginTargetSalesTotal: Decimal;
  /** 連結加算率（1連0、2連0.2、3連/4連0.8） */
  connectedSurchargeRate: Decimal;
  /** 連結加算額 = ①+②原価 ÷ (1−目標利益率) × 連結加算率 */
  connectedSurchargeSales: Decimal;
  /** 配分の目標額 = 連結加算前の目標額 ＋ 連結加算額 */
  targetSalesTotal: Decimal;
  /** 許容上限（目標＋0.1%p）での販売合計＋連結加算額 */
  maxSalesTotal: Decimal;
  fillingUnit: Decimal;
  fillingAmount: Decimal;
  filmMeterUnit: Decimal;
  filmAmount: Decimal;
  /** ①+②+③の販売合計（充填・加工＋フィルム） */
  salesTotal: Decimal;
  /** (販売合計−原価合計)÷販売合計 */
  actualMargin: Decimal;
  withinTolerance: boolean;
};

/**
 * グラビアの充填・加工（①+②）とフィルム（③）の販売ラインを決める。
 * - フィルムm単価は0.1円刻みで、基本100〜200円/mの帯（原価/mが上回る場合は原価以上）に収める。
 * - 充填・加工単価は0.1円刻み。
 * - 販売合計は目標額以上で、実利益率が目標＋0.1%p以内に収まる組み合わせを選ぶ。
 * - 2連・3連/4連は、その目標額の上に①+②の販売額（①+②原価÷(1−目標利益率)）×連結加算率を
 *   上乗せする（1d13bb8 と同じ加算率。2026-12 オーナー決定）。上乗せ分は充填・加工ラインに入る。
 *   候補が複数ある場合は、フィルムm単価が本来の配分値（帯適用後）に最も近いものを選ぶ。
 */
export function allocateGravureSales(input: {
  quantity: Decimal;
  margin: Decimal;
  processingCostTotal: Decimal;
  filmCostTotal: Decimal;
  filmOrderLength: Decimal;
  filmCostPerMeter: Decimal;
  connectedSurchargeRate?: Decimal;
}): GravureMarginAllocation {
  const { quantity, margin, processingCostTotal, filmCostTotal, filmOrderLength } = input;
  const connectedSurchargeRate = Decimal.max(input.connectedSurchargeRate ?? D(0), 0);
  const baseCostTotal = processingCostTotal.plus(filmCostTotal);
  const marginTargetSalesTotal = baseCostTotal.div(D(1).minus(margin));
  const connectedSurchargeSales = processingCostTotal.div(D(1).minus(margin)).times(connectedSurchargeRate);
  const targetSalesTotal = marginTargetSalesTotal.plus(connectedSurchargeSales);
  const toleranceDenominator = D(1).minus(margin).minus(GRAVURE_MARGIN_TOLERANCE);
  const maxSalesTotal = (toleranceDenominator.gt(0) ? baseCostTotal.div(toleranceDenominator) : marginTargetSalesTotal)
    .plus(connectedSurchargeSales);
  const finish = (fillingUnit: Decimal, filmMeterUnit: Decimal, filmAmount: Decimal): GravureMarginAllocation => {
    const fillingAmount = fillingUnit.times(quantity);
    const salesTotal = fillingAmount.plus(filmAmount);
    const actualMargin = salesTotal.gt(0) ? salesTotal.minus(baseCostTotal).div(salesTotal) : D(0);
    return {
      processingCostTotal, filmCostTotal, baseCostTotal,
      marginTargetSalesTotal, connectedSurchargeRate, connectedSurchargeSales, targetSalesTotal, maxSalesTotal,
      fillingUnit, fillingAmount, filmMeterUnit, filmAmount, salesTotal, actualMargin,
      withinTolerance: salesTotal.gte(targetSalesTotal) && salesTotal.lte(maxSalesTotal),
    };
  };
  if (quantity.lte(0)) return finish(D(0), D(0), D(0));
  if (filmOrderLength.lte(0)) {
    return finish(ceilStep(Decimal.max(targetSalesTotal, 0).div(quantity)), D(0), D(0));
  }

  const costPerMeter = Decimal.max(input.filmCostPerMeter, 0);
  const lowUnit = ceilStep(Decimal.max(GRAVURE_FILM_METER_PRICE_MIN, costPerMeter));
  const highUnit = Decimal.max(GRAVURE_FILM_METER_PRICE_MAX, ceilStep(costPerMeter));
  const preferredUnit = Decimal.min(highUnit, Decimal.max(lowUnit, ceilStep(
    filmCostTotal.div(D(1).minus(margin)).div(filmOrderLength),
  )));
  const filmAmountOf = (unit: Decimal) => unit.times(filmOrderLength).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  const minFilling = Decimal.max(0, ceilStep(targetSalesTotal.minus(highUnit.times(filmOrderLength)).div(quantity)).minus(PRICE_STEP));
  const maxFilling = ceilStep(Decimal.max(0, targetSalesTotal.minus(lowUnit.times(filmOrderLength))).div(quantity));
  type Candidate = { fillingUnit: Decimal; filmUnit: Decimal; filmAmount: Decimal; sales: Decimal };
  let bestWithin: Candidate | null = null;
  let bestAny: Candidate | null = null;
  const steps = maxFilling.minus(minFilling).div(PRICE_STEP).toNumber();
  if (steps <= MAX_ALLOCATION_STEPS) {
    for (let fillingUnit = minFilling; fillingUnit.lte(maxFilling); fillingUnit = fillingUnit.plus(PRICE_STEP)) {
      const fillingAmount = fillingUnit.times(quantity);
      let filmUnit = Decimal.max(lowUnit, ceilStep(targetSalesTotal.minus(fillingAmount).div(filmOrderLength)));
      let filmAmount = filmAmountOf(filmUnit);
      if (fillingAmount.plus(filmAmount).lt(targetSalesTotal)) {
        filmUnit = filmUnit.plus(PRICE_STEP);
        filmAmount = filmAmountOf(filmUnit);
      }
      if (filmUnit.gt(highUnit)) continue;
      const sales = fillingAmount.plus(filmAmount);
      if (sales.lt(targetSalesTotal)) continue;
      const candidate = { fillingUnit, filmUnit, filmAmount, sales };
      if (!bestAny || sales.lt(bestAny.sales)) bestAny = candidate;
      if (sales.lte(maxSalesTotal)) {
        const distance = filmUnit.minus(preferredUnit).abs();
        const bestDistance = bestWithin?.filmUnit.minus(preferredUnit).abs();
        if (!bestWithin || !bestDistance || distance.lt(bestDistance) || (distance.eq(bestDistance) && sales.lt(bestWithin.sales))) {
          bestWithin = candidate;
        }
      }
    }
  }
  const chosen = bestWithin ?? bestAny;
  if (chosen) return finish(chosen.fillingUnit, chosen.filmUnit, chosen.filmAmount);
  // 想定外（探索範囲が大きすぎる等）は帯適用後のフィルムに残額を充填・加工で切り上げ配分する。
  const filmAmount = filmAmountOf(preferredUnit);
  return finish(ceilStep(Decimal.max(targetSalesTotal.minus(filmAmount), 0).div(quantity)), preferredUnit, filmAmount);
}

function recommendedFilmMeterUnit(orderLength: Decimal) {
  if (orderLength.gte(1500)) return D(380);
  if (orderLength.gte(1000)) return D(410);
  if (orderLength.gte(500)) return D(450);
  return D(480);
}

function clampFilmMeterUnit(value: Decimal) {
  return Decimal.min(FILM_METER_PRICE_MAX, Decimal.max(FILM_METER_PRICE_MIN, value));
}

export function clampGravureFilmMeterUnit(value: Decimal, costPerMeter?: Decimal | string | number) {
  const costFloor = D(costPerMeter ?? 0);
  const banded = Decimal.min(GRAVURE_FILM_METER_PRICE_MAX, Decimal.max(GRAVURE_FILM_METER_PRICE_MIN, value));
  return Decimal.max(costFloor, banded);
}

export type AutomaticQuotationTotals = {
  quantity: Decimal;
  margin: Decimal;
  taxRate: Decimal;
  fillingCostPerPiece: Decimal;
  pricingFillingCostPerPiece: Decimal;
  processingCostPerPiece: Decimal;
  bulkCostPerPiece: Decimal;
  bulkUsage: Decimal;
  bulkSellingTotal: Decimal;
  copperCostPerPiece: Decimal;
  filmCostPerPiece: Decimal;
  customLotCost: Decimal;
  customQuantity: Decimal;
  customSaleTotal: Decimal;
  customSalePerPiece: Decimal;
  setupCost: Decimal;
  setupQuantity: Decimal;
  setupUnit: Decimal;
  setupAmount: Decimal;
  setupSalePerPiece: Decimal;
  totalCostPerPiece: Decimal;
  copperColorCount: Decimal;
  fillingSellingUnit: Decimal;
  pouchPricePerPiece: Decimal;
  bulkSellingUnit: Decimal;
  copperSellingUnit: Decimal;
  filmSellingUnit: Decimal;
  customUnit: Decimal;
  pricePerPiece: Decimal;
  filmOrderLength: Decimal;
  filmMeterPrice: Decimal;
  roundingAdjustment: Decimal;
  fillingAmount: Decimal;
  bulkAmount: Decimal;
  copperAmount: Decimal;
  copperColorUnit: Decimal;
  /** グラビアのみ: ①+②+③の目標利益率配分。デジタルは null。 */
  gravureMargin: GravureMarginAllocation | null;
  subtotal: Decimal;
  tax: Decimal;
  grandTotal: Decimal;
  display: {
    pricePerPiece: string;
    pouchPricePerPiece: string;
    fillingUnit: string;
    fillingAmount: string;
    bulkUnit: string;
    bulkAmount: string;
    copperUnit: string;
    copperAmount: string;
    copperColorCount: string;
    copperColorUnit: string;
    customUnit: string;
    customAmount: string;
    customQuantity: string;
    setupUnit: string;
    setupAmount: string;
    filmUnit: string;
    filmPouchUnit: string;
    filmAmount: string;
    filmOrderLength: string;
    adjustment: string;
    subtotal: string;
    tax: string;
    grandTotal: string;
  };
};

export function calculateCopperQuotation(input: {
  copperPlateCostYen: string | number | Decimal;
  copperColorCount: string | number | Decimal;
  quantity: string | number | Decimal;
}): { copperSellingUnit: Decimal; copperColorUnit: Decimal; copperAmount: Decimal } | null {
  const quantity = D(input.quantity);
  const copperColorCount = D(input.copperColorCount);
  const copperPlateCostYen = D(input.copperPlateCostYen);
  if (quantity.lte(0) || copperColorCount.lt(0) || copperPlateCostYen.lt(0)) return null;
  if (copperColorCount.eq(0) || copperPlateCostYen.eq(0)) {
    return { copperSellingUnit: D(0), copperColorUnit: D(0), copperAmount: D(0) };
  }
  // 原価＋10%。1色単価は円未満切り上げ（上限なし）。
  const copperColorUnit = copperPlateCostYen
    .times(COPPER_SELLING_MARKUP)
    .div(copperColorCount)
    .toDecimalPlaces(0, Decimal.ROUND_CEIL);
  const copperAmount = copperColorUnit.times(copperColorCount);
  return {
    copperSellingUnit: copperAmount.div(quantity),
    copperColorUnit,
    copperAmount,
  };
}

export function calculateAutomaticQuotation(
  result: CostResult,
  targetMargin: string,
  taxRatePercent = "10",
): AutomaticQuotationTotals | null {
  const quantity = D(result.quantity);
  const margin = D(targetMargin);
  const taxRate = D(taxRatePercent).div(100);
  if (quantity.lte(0) || margin.lte(0) || margin.gte(1) || taxRate.lt(0)) return null;

  const customQuantity = D(1);
  const fillingCostPerPiece = D(result.costPerPieceComponents.bulk)
    .plus(result.costPerPieceComponents.variableProcessing)
    .plus(result.costPerPieceComponents.fixedLot);
  const processingCostPerPiece = D(result.costPerPieceComponents.variableProcessing)
    .plus(result.costPerPieceComponents.fixedLot);
  const bulkCostPerPiece = D(result.costPerPieceComponents.bulk);
  const bulkUsage = D(result.bulkUsageMl);
  // 見積の充填・加工単価は「1連相当の充填原価」に連結加算率（2連+20%、3連/4連+80%）を
  // 適用した値を基準に計算する。検品の連結室ぶんは原価側（fillingCostPerPiece）に反映する。
  const connectedFillingSurcharge = D(CONNECTED_FILLING_SURCHARGE[result.connectedChambers] ?? "0");
  // 加算率（2連+20%／3連/4連+80%）の倍率を厳密に保つため、
  // 中間基準値は丸めず最終表示単価（小数第1位切り上げ）で丸める。
  // 基本額は 1連基準 × 連結室数（2連なら6+6=12円）、その基本額に加算率を乗じる。
  // 充填・加工はバルクを除いた「1連基準の加工原価 × 連結室数」に加算率を乗じる。
  // バルクは当社販売時のみ別ラインで計上する（客給時は原価0＝ラインなし）。
  const isGravure = Boolean(result.gravure);
  // グラビアは ①+② の実原価に目標利益率を適用する（連結加算率は使わない）。
  const gravureProcessingCostTotal = D(result.costComponents.variableProcessing).plus(result.costComponents.fixedLot);
  const pricingFillingCostPerPiece = isGravure
    ? gravureProcessingCostTotal.div(quantity).times(D(1).plus(connectedFillingSurcharge))
    : result.singleConnectedProcessingCostPerPiece
    ? D(result.singleConnectedProcessingCostPerPiece)
      .times(D(result.connectedChambers))
      .times(D(1).plus(connectedFillingSurcharge))
    : processingCostPerPiece;
  const customLotCost = D(result.customCharge);
  const copperCostPerPiece = D(result.copperPlateCostPerPiece);
  const filmCostPerPiece = D(result.costPerPieceComponents.film);
  const totalCostPerPiece = D(result.totalCostPerPiece);
  const filmOrderLength = D(result.film.orderLengthM);
  const copperColorCount = D(result.gravure?.copperPlateCount ?? (result.printingMethod === "digital" ? 0 : 1));

  const fillingSellingUnit = pricingFillingCostPerPiece.div(D(1).minus(margin));
  // バルクは目標利益率による残額配分から独立させ、原価の40%乗（×1.4）で別ライン計上する。
  const bulkSellingTotal = bulkCostPerPiece.times(quantity).times(BULK_SELLING_MARKUP);
  const bulkSellingUnit = bulkUsage.gt(0) ? bulkSellingTotal.div(bulkUsage) : D(0);
  const filmSellingUnit = isGravure
    ? D(result.costComponents.film).div(quantity).div(D(1).minus(margin))
    : filmCostPerPiece.div(D(1).minus(margin));
  const customSaleTotal = calculateCustomQuotationTotal(customLotCost);
  const customUnit = customQuantity.gt(0) ? customSaleTotal.div(customQuantity) : D(0);
  const customSalePerPiece = customSaleTotal.div(quantity);
  const setupQuantity = D(result.setupQuantity ?? "1");
  const setupCost = D(result.setupCostUnit ?? "0");
  const setupSaleTotal = setupCost
    .times(setupQuantity)
    .div(D(1).minus(margin))
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const setupUnit = setupQuantity.gt(0) ? setupSaleTotal.div(setupQuantity) : D(0);
  const setupSalePerPiece = quantity.gt(0) ? setupSaleTotal.div(quantity) : D(0);

  const copperQuote = calculateCopperQuotation({
    copperPlateCostYen: result.copperPlateCost,
    copperColorCount,
    quantity,
  });
  const copperSellingUnit = copperQuote?.copperSellingUnit ?? D(0);
  const copperColorUnit = copperQuote?.copperColorUnit ?? D(0);
  const copperAmount = copperQuote?.copperAmount ?? D(0);
  // カスタム／セットアップは独立固定金額ラインのため、充填・フィルムの目標配分から除外する。
  const allocationPricePerPiece = fillingSellingUnit
    .plus(copperSellingUnit)
    .plus(filmSellingUnit);
  const allocationSubtotal = allocationPricePerPiece.times(quantity);
  const idealSubtotal = allocationSubtotal.floor();
  const roundingAdjustment = idealSubtotal.minus(allocationSubtotal);
  const tax = idealSubtotal.times(taxRate).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const grandTotal = idealSubtotal.plus(tax);

  // 見積単価（充填・加工／フィルムm単価）は小数第1位で切り上げる。
  const roundUnit = (value: Decimal) => value.toDecimalPlaces(1, Decimal.ROUND_UP);
  const targetTotal = allocationSubtotal;

  let fillingUnit: Decimal;
  let filmMeterUnit: Decimal;
  let gravureMargin: GravureMarginAllocation | null = null;
  // バルク販売単価はバルク総売上÷使用量（円/g）。使用量が0ならライン金額も0扱いにする。
  const bulkUnit = bulkUsage.gt(0) ? roundUnit(bulkSellingUnit) : D(0);
  const bulkAmount = bulkSellingTotal;
  if (isGravure) {
    // A film quotation line must never be shown below its own master cost.
    const gravureFilmCostPerMeter = D(result.film.unitPrice).gt(0)
      ? D(result.film.unitPrice)
      : filmOrderLength.gt(0) ? D(result.film.filmTotal).div(filmOrderLength) : D(0);
    gravureMargin = allocateGravureSales({
      quantity,
      margin,
      processingCostTotal: gravureProcessingCostTotal,
      connectedSurchargeRate: connectedFillingSurcharge,
      filmCostTotal: D(result.costComponents.film),
      filmOrderLength,
      filmCostPerMeter: gravureFilmCostPerMeter,
    });
    filmMeterUnit = gravureMargin.filmMeterUnit;
    fillingUnit = gravureMargin.fillingUnit;
  } else {
    filmMeterUnit = clampFilmMeterUnit(recommendedFilmMeterUnit(filmOrderLength));
    const filmBaseAmount = filmMeterUnit.times(filmOrderLength);
    const remainingFillingAmount = Decimal.max(
      targetTotal.minus(filmBaseAmount).minus(copperAmount),
      0,
    );
    fillingUnit = quantity.gt(0)
      ? roundUnit(remainingFillingAmount.div(quantity))
      : D(0);
  }

  const filmAmount = roundQuotationFilmAmount(filmMeterUnit, filmOrderLength);
  const fillingAmount = fillingUnit.times(quantity);
  const customAmount = customUnit.times(customQuantity);
  const setupAmount = setupSaleTotal;
  const filmPouchUnit = quantity.gt(0) ? filmAmount.div(quantity) : D(0);
  const lineTotal = quotationLineTotal({ fillingAmount, bulkAmount, setupAmount, filmAmount, copperAmount, customAmount });
  // パウチ本体単価は充填・加工＋フィルムのみ。独立ライン（バルク／セットアップ／金型／銅版）は含めない。
  const pouchPricePerPiece = quantity.gt(0)
    ? fillingAmount.plus(filmAmount).div(quantity)
    : D(0);
  const displayedTax = quotationSalesTax(lineTotal, taxRate);
  const displayedGrandTotal = lineTotal.plus(displayedTax);
  const displayedPricePerPiece = quantity.gt(0) ? lineTotal.div(quantity) : D(0);

  return {
    quantity,
    margin,
    taxRate,
    fillingCostPerPiece,
    pricingFillingCostPerPiece,
    copperCostPerPiece,
    filmCostPerPiece,
    customLotCost,
    customQuantity,
    customSaleTotal,
    customSalePerPiece,
    setupCost,
    setupQuantity,
    setupUnit,
    setupAmount,
    setupSalePerPiece,
    totalCostPerPiece,
    copperColorCount,
    fillingSellingUnit,
    pouchPricePerPiece,
    bulkSellingUnit,
    processingCostPerPiece,
    bulkCostPerPiece,
    bulkUsage,
    bulkSellingTotal,
    copperSellingUnit,
    copperColorUnit,
    gravureMargin,
    filmSellingUnit,
    customUnit,
    pricePerPiece: displayedPricePerPiece,
    filmOrderLength,
    filmMeterPrice: D(result.film.unitPrice),
    roundingAdjustment: lineTotal.minus(allocationSubtotal),
    fillingAmount,
    bulkAmount,
    copperAmount,
    subtotal: lineTotal,
    tax: displayedTax,
    grandTotal: displayedGrandTotal,
    display: {
      pricePerPiece: displayedPricePerPiece.toString(),
      pouchPricePerPiece: pouchPricePerPiece.toString(),
      fillingUnit: fillingUnit.toString(),
      fillingAmount: fillingAmount.toString(),
      bulkUnit: bulkUnit.toString(),
      bulkAmount: bulkAmount.toString(),
      copperUnit: quantity.gt(0) ? copperAmount.div(quantity).toString() : "0",
      copperAmount: copperAmount.toString(),
      copperColorCount: copperColorCount.toString(),
      copperColorUnit: copperColorUnit.toString(),
      customUnit: customUnit.toString(),
      customAmount: customAmount.toString(),
      customQuantity: customQuantity.toString(),
      setupUnit: setupUnit.toString(),
      setupAmount: setupAmount.toString(),
      filmUnit: filmMeterUnit.toString(),
      filmPouchUnit: filmPouchUnit.toString(),
      filmAmount: filmAmount.toString(),
      filmOrderLength: filmOrderLength.toString(),
      adjustment: "-",
      subtotal: lineTotal.toString(),
      tax: displayedTax.toString(),
      grandTotal: displayedGrandTotal.toString(),
    },
  };
}
