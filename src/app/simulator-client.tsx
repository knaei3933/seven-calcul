"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CalculationInput, CostResult } from "@/lib/calculation";
import { CONNECTED_PRODUCTION_SPEED_FACTOR, defaultParameters, defaultProductionSpeedForSpec, machineChargeBasis, sizeMaster, standardSizeMasterForSpec } from "@/lib/constants";
import { displayAmount } from "@/lib/calculation";
import { D, Decimal, parseDecimal, sum } from "@/lib/decimal";
import { CURRENT_CHECKLIST_SNAPSHOT_KEY, buildCalculationChecklistSnapshot } from "@/lib/calculation-checklist";
import Link from "next/link";
import { defaultGravureRollParameters, type GravureRollParameters } from "@/lib/gravure-roll";
import { formatCurrency, formatNumber } from "@/lib/serialization";
import { QUOTATION_DRAFT_KEY, buildQuotationDraft, buildRedactedQuotationDraft } from "@/lib/quotation-draft";
import { calculateAutomaticQuotation } from "@/lib/quotation-pricing";
import { calculateRequiredProductionLength, deriveCustomSizeMaster, shippingUnitForWidth } from "@/lib/size-calculations";
import { activeMaterialWidthMm } from "@/lib/purchase-order";
import { isCalculationRequest } from "@/lib/calculation-provenance";
import type { CostParameters, PouchSpec, PrintingMethod, SizeKey } from "@/lib/types";
import { SIMULATOR_STALE_STATUS_KEY } from "@/lib/quotation-shared";
import type { ReturnedPublicProjection } from "@/lib/gravure-price-store";
import {
  loadLiquidMaster,
  newLiquidMasterId,
  removeLiquidMaster,
  upsertLiquidMaster,
  type LiquidMasterItem,
} from "@/lib/liquid-store";
import { candidateSkuOrderLengthM, type PrintCandidate } from "@/lib/print-recommendation";
import type { GravureRollCostResult } from "@/lib/gravure-roll";
import type { SascheCandidate } from "@/lib/sasche-gravure";

const MARGIN_OPTIONS = {
  digital: ["0.4", "0.35", "0.3", "0.25"],
  gravure: ["0.3", "0.25", "0.2"],
} as const;
type MarginSelection = { option: string; customPercent: string };
const DEFAULT_MARGIN_SELECTIONS: Record<PrintingMethod, MarginSelection> = {
  digital: { option: MARGIN_OPTIONS.digital[0], customPercent: "45" },
  gravure: { option: MARGIN_OPTIONS.gravure[0], customPercent: "30" },
};
const MACHINE_BREAKDOWN_DEFAULTS = { ...machineChargeBasis } as const;
type MachineBreakdownKey = keyof typeof MACHINE_BREAKDOWN_DEFAULTS;
const MACHINE_BREAKDOWN_LABELS: Record<MachineBreakdownKey, string> = {
  acquisitionCostYen: "設備取得価額 (円)",
  usefulLifeYears: "耐用年数 (年・定額法・残存価額0)",
  annualElectricityKwh: "年間使用電力量 (kWh/年)",
  electricityUnitPriceYen: "電力単価 (円/kWh)",
  annualOperatingHours: "年間稼働時間 (時間/年)",
};
const SIMULATOR_STATE_KEY = "pouch-simulator-state-v1";
const INPUT_BASIS_SELECTION_ID = "__input_basis__";
const INPUT_PRINTING_METHOD: PrintingMethod = "digital";
const CALCULATION_REQUEST_TIMEOUT_MS = 15000;

type CalculationPayload = {
  result?: unknown;
  originalResult?: unknown;
  candidates?: unknown;
  pricingSnapshot?: unknown;
  projection?: unknown;
  returnedProjection?: unknown;
  error?: string;
};

type QuoteIssuancePricingSnapshot = {
  id: string;
  sha256: string;
  publicProjection: ReturnedPublicProjection;
};

type ServerCalculation = {
  result: CostResult;
  originalResult: CostResult;
  candidates: PrintCandidate[];
  inputJson: string;
  requestNonQuantityJson?: string;
  selectedCandidateId: string;
  originalQuantity?: string;
  originalSkuQuantities?: string[];
  originalInputJson?: string;
  originalRequestNonQuantityJson?: string;
  originalPrintingMethod?: PrintingMethod;
  calculationRequest?: CalculationInput;
  originalCalculationRequest?: CalculationInput;
  pricingSnapshot?: QuoteIssuancePricingSnapshot;
};

type RedactedCalculation = {
  projection: ReturnedPublicProjection;
  originalRequest: CalculationInput;
  request: CalculationInput;
  selectedCandidateId: string;
};

async function postCalculationWithTimeout(request: CalculationInput): Promise<{
  response: Response;
  payload: CalculationPayload;
}> {
  const controller = new AbortController();
  const timeoutError = new Error("calculation_request_timeout");
  timeoutError.name = "TimeoutError";
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, CALCULATION_REQUEST_TIMEOUT_MS);
  });

  try {
    const requestPromise = (async () => {
      const response = await fetch("/api/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      return { response, payload: await response.json() as CalculationPayload };
    })();
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function issuancePricingSnapshotFromPayload(payload: CalculationPayload): QuoteIssuancePricingSnapshot | null {
  const projection = returnedProjectionFrom(payload);
  if (!projection) return null;
  const metadata = payload.pricingSnapshot;
  if (
    !metadata || typeof metadata !== "object"
    || typeof (metadata as { id?: unknown }).id !== "string"
    || typeof (metadata as { sha256?: unknown }).sha256 !== "string"
  ) return null;
  return {
    id: projection.pricingSnapshot.id,
    sha256: projection.pricingSnapshot.sha256,
    publicProjection: projection,
  };
}

function calculationErrorFor(error: unknown, fallbackCode: string): { code: string; message: string } {
  if (error instanceof Error && error.name === "TimeoutError") {
    return {
      code: "calculation_request_timeout",
      message: "サーバーへの接続が15秒でタイムアウトしました。ネットワークとサーバー状態を確認し、もう一度「サーバーで再計算する」を押してください。",
    };
  }
  if (error instanceof TypeError) {
    return {
      code: "calculation_network_error",
      message: "サーバーに接続できませんでした。ネットワークを確認し、もう一度「サーバーで再計算する」を押してください。",
    };
  }
  const code = error instanceof Error && error.message ? error.message : fallbackCode;
  return {
    code,
    message: `計算を続けられませんでした。入力内容を見直して、もう一度「サーバーで再計算する」を押してください。（エラー: ${code}）`,
  };
}

function returnedProjectionFrom(payload: CalculationPayload): ReturnedPublicProjection | null {
  if (isReturnedPublicProjection(payload)) return payload;
  if (isReturnedPublicProjection(payload.projection)) return payload.projection;
  return isReturnedPublicProjection(payload.returnedProjection) ? payload.returnedProjection : null;
}

function candidateSelectionErrorMessage(code: string): string {
  if (code === "candidate_price_changed") {
    return "Y調達マスターの単価が更新されているため、表示中の候補は古い金額です。「候補を再取得」で最新候補を出し直してください。（エラー: candidate_price_changed）";
  }
  return `候補を反映できませんでした。状態は変わっていません。もう一度候補を選択してください。このダイアログの「閉じる」で状態を確認することもできます。（エラー: ${code}）`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumberString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Number(value));
}

const NON_NEGATIVE_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

function isFiniteDecimalString(value: unknown): value is string {
  return typeof value === "string"
    && NON_NEGATIVE_DECIMAL_PATTERN.test(value)
    && Number.isFinite(Number(value));
}

function hasRequiredFields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && keys.every((key) => value[key] !== undefined);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isCostResult(value: unknown): value is CostResult {
  if (
    !hasRequiredFields(value, [
      "printingMethod", "quantity", "connectedChambers", "chamberCount", "fillMlPerChamber",
      "totalFillMlPerPouch", "fillingMethod", "fillingLanes", "baseProductionSpeedPerMinute",
      "effectiveProductionSpeed", "lanesPerCycle", "productionRunQuantity", "productionHours",
      "inspectionHours", "bulkLossRate", "initialChargeMl", "testFillMl", "bulkUsageMl", "bulkCost",
      "bulkCostPerPiece", "materialCostPerPiece", "variableLaborPerPiece", "machineVariablePerPiece",
      "variableProcessingPerPiece", "variableProcessingTotal", "fixedLotCost", "fixedCostPerPiece",
      "customCharge", "setupCost", "setupCostPerPiece", "setupCostUnit", "setupQuantity", "sellerProfitBaseCost", "sellerProfitRate", "sellerProfitCost", "totalCostPerPiece",
      "costTotal", "costComponents", "costPerPieceComponents", "sellingPrices", "film",
      "copperPlateCost", "copperPlateCostPerPiece", "gravurePricingMode", "warnings", "audit",
    ])
  ) {
    return false;
  }

  const result = value as unknown as CostResult;
  const numericStringKeys = [
    "quantity", "chamberCount", "fillMlPerChamber", "totalFillMlPerPouch", "baseProductionSpeedPerMinute",
    "effectiveProductionSpeed", "productionRunQuantity", "productionHours", "inspectionHours", "bulkLossRate",
    "initialChargeMl", "testFillMl", "bulkUsageMl", "bulkCost", "bulkCostPerPiece", "materialCostPerPiece",
    "variableLaborPerPiece", "machineVariablePerPiece", "variableProcessingPerPiece", "variableProcessingTotal",
    "fixedLotCost", "fixedCostPerPiece", "customCharge", "setupCost", "setupCostPerPiece", "setupCostUnit", "setupQuantity", "sellerProfitBaseCost", "sellerProfitRate",
    "sellerProfitCost", "totalCostPerPiece", "costTotal", "copperPlateCost", "copperPlateCostPerPiece",
  ] as const;
  if (
    !["digital", "gravure"].includes(result.printingMethod)
    || ![1, 2, 3, 4].includes(result.connectedChambers)
    || typeof result.fillingMethod !== "string"
    || !Number.isInteger(result.fillingLanes)
    || result.fillingLanes <= 0
    || !["standard", "sasche"].includes(result.gravurePricingMode)
    || !Array.isArray(result.warnings)
    || result.warnings.some((warning) => typeof warning !== "string")
    || !numericStringKeys.every((key) => isFiniteNumberString(result[key]))
  ) {
    return false;
  }

  const costComponentKeys = ["film", "copperPlate", "bulk", "variableProcessing", "fixedLot", "custom", "setup"] as const;
  if (
    !hasRequiredFields(result.costComponents, costComponentKeys)
    || !costComponentKeys.every((key) => isFiniteNumberString(result.costComponents[key]))
    || !hasRequiredFields(result.costPerPieceComponents, costComponentKeys)
    || !costComponentKeys.every((key) => isFiniteNumberString(result.costPerPieceComponents[key]))
  ) {
    return false;
  }

  if (
    !Array.isArray(result.sellingPrices)
    || result.sellingPrices.length === 0
    || !result.sellingPrices.every((price) => hasRequiredFields(price, [
      "margin", "pricePerPiece", "totalSales", "profit",
    ]) && [price.margin, price.pricePerPiece, price.totalSales, price.profit].every(isFiniteNumberString))
  ) {
    return false;
  }

  if (
    !hasRequiredFields(result.film, [
      "requiredLengthM", "orderLengthM", "lossM", "effectiveLengthM", "actualQuantity", "pricingQuantity",
      "unitPrice", "filmBaseCost", "domesticShipping", "overseasShipping", "customs", "filmTotal",
      "filmCostPerPiece", "shippingTrips", "orderAdjustment", "skuCosts",
    ])
    || !["none", "minimum_sku_allocation", "minimum_total_allocation"].includes(result.film.orderAdjustment)
    || !Array.isArray(result.film.skuCosts)
    || !result.film.skuCosts.every((skuCost) => hasRequiredFields(skuCost, [
      "skuCode", "name", "quantity", "fillMlPerChamber", "colorCount", "requiredLengthM", "orderLengthM",
      "filmCost", "multiplier", "consideredLengthM", "appliedBand", "webWidthMm",
    ]) && isFiniteNumberString(skuCost.quantity) && isFiniteNumberString(skuCost.filmCost))
  ) {
    return false;
  }

  return hasRequiredFields(result.audit, [
    "calculationVersion", "inputJsonSha256", "resultJsonSha256", "digitalFilmPriceMode",
    "unresolvedInputFlags", "componentReconciliationDifference",
  ])
    && typeof result.audit.calculationVersion === "string"
    && typeof result.audit.inputJsonSha256 === "string"
    && typeof result.audit.resultJsonSha256 === "string"
    && typeof result.audit.digitalFilmPriceMode === "string"
    && Array.isArray(result.audit.unresolvedInputFlags)
    && result.audit.unresolvedInputFlags.every((flag) => typeof flag === "string")
    && isFiniteNumberString(result.audit.componentReconciliationDifference);
}

export function isReturnedPublicProjection(value: unknown): value is ReturnedPublicProjection {
  if (!isRecord(value)) return false;
  const metadata = value.pricingSnapshot;
  const size = value.size;
  const allowedTopKeys = [
    "calculationVersion", "candidates", "connectedChambers", "fillingMethod", "pricingSnapshot",
    "printingMethod", "publicProjectionHash", "quantity", "resultHash", "selectedCandidateId", "size",
  ];
  return Object.keys(value).sort().join() === allowedTopKeys.join()
    && typeof value.publicProjectionHash === "string"
    && typeof value.calculationVersion === "string"
    && typeof value.printingMethod === "string"
    && typeof value.quantity === "string"
    && isFiniteNumber(value.connectedChambers)
    && typeof value.fillingMethod === "string"
    && typeof value.selectedCandidateId === "string"
    && typeof value.resultHash === "string"
    && isRecord(metadata)
    && Object.keys(metadata).sort().join() === "asOf,id,resolverVersion,sha256,view"
    && typeof metadata.id === "string"
    && typeof metadata.sha256 === "string"
    && typeof metadata.resolverVersion === "string"
    && typeof metadata.asOf === "string"
    && metadata.view === "redacted"
    && isRecord(size)
    && Object.keys(size).sort().join() === "lengthMm,widthMm"
    && typeof size.widthMm === "string"
    && typeof size.lengthMm === "string"
    && Array.isArray(value.candidates)
    && value.candidates.length > 0
    && value.candidates.every((candidate) => {
      if (!isRecord(candidate)) return false;
      const knownKeys = new Set([
        "allInCostPerPieceYen", "adjustedQuantity", "adjustedSkuQuantities",
        "capacityQuantity", "colorText", "compositionText", "detailLabel", "effectiveLengthM",
        "filmCostPerPieceYen", "filmTotalYen", "id", "materialText", "orderLengthM", "pouchSpecText",
        "patternText", "printingMethod", "requiredLengthM", "route",
      ]);
      return Object.keys(candidate).every((key) => knownKeys.has(key))
        && typeof candidate.id === "string"
        && typeof candidate.route === "string"
        && typeof candidate.printingMethod === "string"
        && typeof candidate.adjustedQuantity === "string"
        && typeof candidate.capacityQuantity === "string"
        && Array.isArray(candidate.adjustedSkuQuantities)
        && candidate.adjustedSkuQuantities.every(isFiniteNumberString)
        && typeof candidate.requiredLengthM === "string"
        && typeof candidate.orderLengthM === "string"
        && typeof candidate.effectiveLengthM === "string"
        && typeof candidate.filmTotalYen === "string"
        && typeof candidate.filmCostPerPieceYen === "string";
    });
}

function isFilmOrder(value: unknown): value is { skuCode: string; requiredLengthM: string; orderLengthM: string } {
  return hasRequiredFields(value, ["skuCode", "requiredLengthM", "orderLengthM"])
    && typeof value.skuCode === "string"
    && isFiniteNumberString(value.requiredLengthM)
    && isFiniteNumberString(value.orderLengthM);
}

function isSascheCandidate(value: unknown): value is SascheCandidate {
  if (
    !hasRequiredFields(value, [
      "id", "webWidthMm", "matchedWidthMm", "laneCount", "printTierM", "patternCount", "filmLabel",
      "baseApproxLengthM", "outputLengthM", "requiredLengthM", "quantity", "adjustedQuantity",
      "quantityReductionRatio", "quantityToleranceExceeded", "colorCount", "supplierUnitPriceYenPerM",
      "sellerMarkup", "filmUnitPriceYen", "filmTotalYen", "plateUnitPriceYen", "plateTotalYen",
      "surplusLengthM", "shortageLengthM", "surplusRatio", "feasible", "recommended", "comparisonRank",
    ])
  ) {
    return false;
  }

  const sasche = value as unknown as SascheCandidate;
  const numericStringKeys = [
    "outputLengthM", "requiredLengthM", "quantity", "adjustedQuantity", "quantityReductionRatio",
    "supplierUnitPriceYenPerM", "filmUnitPriceYen", "filmTotalYen", "plateUnitPriceYen", "plateTotalYen",
    "surplusLengthM", "shortageLengthM", "surplusRatio",
  ] as const;
  return typeof sasche.id === "string" && sasche.id.length > 0
    && [sasche.webWidthMm, sasche.matchedWidthMm, sasche.baseApproxLengthM].every((width) => isFiniteNumber(width) && width > 0)
    && [1, 2].includes(sasche.laneCount)
    && [2000, 4000].includes(sasche.printTierM)
    && isNonNegativeInteger(sasche.patternCount)
    && isNonNegativeInteger(sasche.colorCount)
    && sasche.filmLabel === "Y"
    && isFiniteDecimalString(sasche.sellerMarkup)
    && typeof sasche.quantityToleranceExceeded === "boolean"
    && typeof sasche.feasible === "boolean"
    && typeof sasche.recommended === "boolean"
    && isFiniteNumber(sasche.comparisonRank)
    && numericStringKeys.every((key) => isFiniteNumberString(sasche[key]))
    && (sasche.skuOutputLengthsM === undefined
      || (Array.isArray(sasche.skuOutputLengthsM) && sasche.skuOutputLengthsM.every(isFiniteNumberString)))
    && (sasche.skuPatternIds === undefined
      || (Array.isArray(sasche.skuPatternIds) && sasche.skuPatternIds.every((id) => typeof id === "string")));
}

function isGravureRollCostResult(value: unknown): value is GravureRollCostResult {
  if (
    !hasRequiredFields(value, [
      "requiredLengthM", "orderPatternCount", "deliverableLengthM", "productionLengthM", "lossLengthM",
      "materialWidthMm", "finalHeatSealWidthMm", "materialCostYen", "printingCostYen", "laminationCostYen",
      "filmCostYen", "manufacturerMarginCostYen", "customsBaseCostYen", "customsCostYen",
      "overseasShippingCostYen", "shippingTrips", "filmLabel", "copperPlateCount",
      "copperPlateUnitPriceYen", "copperPlateCostYen", "totalGravureCostYen", "smallWidthTier",
      "smallWidthManufacturerUnitPriceKRWPerM", "filmCostPerPieceYen", "copperPlateCostPerPieceYen",
      "recommendedQuantity", "recommendedQuantityUtilization",
    ])
  ) {
    return false;
  }

  const roll = value as unknown as GravureRollCostResult;
  const numericStringKeys = [
    "requiredLengthM", "deliverableLengthM", "productionLengthM", "lossLengthM", "materialWidthMm",
    "finalHeatSealWidthMm", "materialCostYen", "printingCostYen", "laminationCostYen", "filmCostYen",
    "manufacturerMarginCostYen", "customsBaseCostYen", "customsCostYen", "overseasShippingCostYen",
    "copperPlateUnitPriceYen", "copperPlateCostYen", "totalGravureCostYen",
    "smallWidthManufacturerUnitPriceKRWPerM", "filmCostPerPieceYen", "copperPlateCostPerPieceYen",
    "recommendedQuantity", "recommendedQuantityUtilization",
  ] as const;
  return isNonNegativeInteger(roll.orderPatternCount)
    && isNonNegativeInteger(roll.shippingTrips)
    && isNonNegativeInteger(roll.copperPlateCount)
    && ["K", "Y"].includes(roll.filmLabel)
    && typeof roll.smallWidthTier === "boolean"
    && numericStringKeys.every((key) => isFiniteNumberString(roll[key]));
}

function isPrintCandidate(value: unknown): value is PrintCandidate {
  if (
    !hasRequiredFields(value, [
      "id", "route", "routeLabel", "sourceLabel", "detailLabel", "printingMethod",
      "originalQuantity", "capacityQuantity", "capacityPlanningDifference", "adjustedQuantity",
      "adjustedSkuQuantities", "requiredLengthM", "orderLengthM", "effectiveLengthM",
      "surplusLengthM", "shortageLengthM", "surplusRatio", "quantityDelta",
      "quantityShortfallRatio", "surplusPieces", "shortagePieces", "isFulfilling",
      "isPractical", "isExactQuantity", "selectionTag", "includedUnitPricePerM",
      "filmTotalYen", "filmCostPerPieceYen", "recommended", "toleranceExceeded", "priceBreak",
    ])
  ) {
    return false;
  }

  const candidate = value as unknown as PrintCandidate;
  const numericStringKeys = [
    "originalQuantity", "capacityQuantity", "capacityPlanningDifference", "adjustedQuantity",
    "requiredLengthM", "orderLengthM", "effectiveLengthM", "surplusLengthM", "shortageLengthM",
    "surplusRatio", "quantityDelta", "quantityShortfallRatio", "surplusPieces", "shortagePieces",
    "includedUnitPricePerM", "filmTotalYen", "filmCostPerPieceYen",
  ] as const;
  const optionalNumericStringKeys = [
    "incrementalFilmTotalYen", "incrementalQuantity", "incrementalCostPerAdditionalPieceYen",
    "copperPlateTotalYen", "allInTotalCostYen", "allInCostPerPieceYen", "allInDeltaYen",
  ] as const;
  const optionalTextKeys = [
    "pouchSpecText", "colorText", "materialText", "compositionText", "patternText", "orderReason",
  ] as const;

  return typeof candidate.id === "string" && candidate.id.length > 0
    && ["D", "K", "Y"].includes(candidate.route)
    && ["digital", "gravure"].includes(candidate.printingMethod)
    && [candidate.routeLabel, candidate.sourceLabel, candidate.detailLabel, candidate.selectionTag]
      .every((label) => typeof label === "string")
    && [candidate.isFulfilling, candidate.isPractical, candidate.isExactQuantity, candidate.recommended,
      candidate.toleranceExceeded, candidate.priceBreak].every((flag) => typeof flag === "boolean")
    && Array.isArray(candidate.adjustedSkuQuantities)
    && candidate.adjustedSkuQuantities.length > 0
    && candidate.adjustedSkuQuantities.every(isFiniteNumberString)
    && numericStringKeys.every((key) => isFiniteNumberString(candidate[key]))
    && optionalTextKeys.every((key) => candidate[key] === undefined || typeof candidate[key] === "string")
    && optionalNumericStringKeys.every((key) => candidate[key] === undefined || isFiniteNumberString(candidate[key]))
    && (candidate.skuPatternCounts === undefined
      || (Array.isArray(candidate.skuPatternCounts) && candidate.skuPatternCounts.every(isNonNegativeInteger)))
    && (candidate.filmOrders === undefined
      || (Array.isArray(candidate.filmOrders) && candidate.filmOrders.every(isFilmOrder)))
    && (candidate.sasche === undefined || (candidate.route === "Y" && isSascheCandidate(candidate.sasche)))
    && (candidate.gravureRoll === undefined || (candidate.route === "K" && isGravureRollCostResult(candidate.gravureRoll)));
}

function marginRate(selection: MarginSelection): string {
  return selection.option === "custom" ? parseDecimal(selection.customPercent)?.div(100).toString() ?? "" : selection.option;
}

function legacyMarginSelection(method: PrintingMethod, option?: string, customRate?: string): MarginSelection {
  const options: readonly string[] = MARGIN_OPTIONS[method];
  return {
    option: option === "custom" || (option && options.includes(option)) ? option : options[0],
    customPercent: parseDecimal(customRate)?.times(100).toString() ?? DEFAULT_MARGIN_SELECTIONS[method].customPercent,
  };
}

function normalizeLegacySizeSelection<T extends { sizeKey?: SizeKey; connected?: "1" | "2" | "3" | "4" }>(form: T): T {
  if (form.sizeKey === "round-60x80-2") {
    return { ...form, sizeKey: "round-60x80", connected: form.connected ?? "2" };
  }
  if (form.sizeKey === "round-70x120-3") {
    return { ...form, sizeKey: "round-70x120", connected: form.connected ?? "3" };
  }
  return form;
}

function candidateRouteText(candidate: PrintCandidate): string {
  return `${candidate.route} / ${candidate.sourceLabel}${candidate.printingMethod === "gravure" ? "（グラビア印刷）" : ""}`;
}

function preferredComparisonCandidates(candidates: PrintCandidate[], shortagePlansVisible: boolean): PrintCandidate[] {
  const visible = candidates.filter((candidate) => (
    candidate.isFulfilling
    || shortagePlansVisible
    || isNearTargetShortage(candidate)
  ));
  return (["D", "K", "Y"] as const).map((route) => {
    const routeCandidates = visible.filter((candidate) => candidate.route === route);
    return routeCandidates.find((candidate) => candidate.isExactQuantity)
      ?? routeCandidates.find((candidate) => candidate.isFulfilling)
      ?? routeCandidates[0];
  }).filter((candidate): candidate is PrintCandidate => Boolean(candidate));
}

function isNearTargetShortage(candidate: PrintCandidate): boolean {
  if (candidate.isFulfilling) return false;
  const originalQuantity = D(candidate.originalQuantity);
  const shortagePieces = D(candidate.shortagePieces);
  return shortagePieces.gt(0) && originalQuantity.gt(0)
    && shortagePieces.div(originalQuantity).lte("0.15");
}

function sameFilmPlanAsInput(candidate: PrintCandidate, originalResult: CostResult): boolean {
  return candidate.route === "D"
    && candidate.printingMethod === "digital"
    && D(candidate.orderLengthM).eq(D(originalResult.film.orderLengthM))
    && D(candidate.filmTotalYen).eq(D(originalResult.film.filmTotal));
}

function overproductionMultiple(candidate: PrintCandidate): Decimal | null {
  const customerQuantity = D(candidate.originalQuantity);
  // The roll/pattern may remain much larger than the released plan even when
  // an exact-quantity candidate is selected. Inventory risk follows capacity.
  const plannedQuantity = D(candidate.capacityQuantity);
  if (!candidate.isFulfilling || customerQuantity.lte(0)) return null;
  const multiple = plannedQuantity.div(customerQuantity);
  return candidate.route === "K" || multiple.gte(2)
    ? multiple.toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    : null;
}

function comparisonRisk(candidate: PrintCandidate): string {
  const multiple = overproductionMultiple(candidate);
  if (multiple) return `製作可能数は顧客発注の${formatNumber(multiple.toString(), 1)}倍／在庫リスク`;
  if (D(candidate.capacityQuantity).lt(D(candidate.originalQuantity))) {
    return `製作可能数不足 ${formatNumber(D(candidate.originalQuantity).minus(D(candidate.capacityQuantity)).toString(), 0)}枚`;
  }
  if (D(candidate.shortagePieces ?? "0").gt(0)) {
    return `顧客発注に ${formatNumber(candidate.shortagePieces, 0)}枚不足`;
  }
  return "—";
}

function RecommendationCandidateCard({
  candidate,
  selected,
  pending,
  onSelect,
}: {
  candidate: PrintCandidate;
  selected: boolean;
  pending: boolean;
  onSelect: (candidate: PrintCandidate) => void;
}) {
  const overproduction = overproductionMultiple(candidate);
  return (
    <button
      type="button"
      className={selected ? "recommendation-card selected" : "recommendation-card"}
      onClick={() => onSelect(candidate)}
      disabled={pending}
    >
      {selected ? <span className="selection-status card-selection-status">選択中</span> : null}
      <span className="recommendation-label">
        {candidateRouteText(candidate)}
        {candidate.recommended ? <em>推奨</em> : null}
      </span>
      <span className="selection-tag">{candidate.selectionTag}</span>
      <span>{candidate.pouchSpecText}</span>
      <span>{candidate.patternText}</span>
      <span>{candidate.colorText} ／ {candidate.compositionText}</span>
      <span>
        {formatNumber(candidate.adjustedQuantity, 0)}枚{candidate.adjustedSkuQuantities.length > 1 ? `（SKU ${candidate.adjustedSkuQuantities.map((quantity) => formatNumber(quantity, 0)).join("+")}）` : ""}
      </span>
      <span>製作可能 {formatNumber(candidate.capacityQuantity, 0)}枚 ／ 計画 {formatNumber(candidate.adjustedQuantity, 0)}枚 ／ 1,000枚刻み差 {formatNumber(candidate.capacityPlanningDifference, 0)}枚</span>
      <span>
        選択時：製造計画 {formatNumber(candidate.adjustedQuantity, 0)}枚で試算
        {D(candidate.shortagePieces ?? "0").gt(0) ? `（顧客発注より ${formatNumber(candidate.shortagePieces, 0)}枚不足）` : ""}
      </span>
      <span>{formatNumber(candidate.orderLengthM, 0)}m ／ {formatCurrency(candidate.includedUnitPricePerM, 2)}/m</span>
      <span>1枚 {formatCurrency(candidate.filmCostPerPieceYen, 2)} ／ 余剰 {formatNumber(candidate.surplusLengthM, 0)}m</span>
      <span>{candidate.orderReason}</span>
      {candidate.incrementalFilmTotalYen && D(candidate.incrementalFilmTotalYen).abs().gt(1) ? (
        <span data-testid={`candidate-${candidate.route}-film-delta`}>
          フィルムのみ差額 {formatCurrency(candidate.incrementalFilmTotalYen, 0)}
          {candidate.incrementalQuantity && candidate.incrementalCostPerAdditionalPieceYen && D(candidate.incrementalQuantity).gt(0)
            ? `／ 追加 ${formatNumber(candidate.incrementalQuantity, 0)}枚で ${formatCurrency(candidate.incrementalCostPerAdditionalPieceYen, 2)}/枚`
            : ""}
        </span>
      ) : null}
      {D(candidate.copperPlateTotalYen ?? "0").gt(0) ? (
        <span data-testid={`candidate-${candidate.route}-copper`}>
          銅版費 +{formatCurrency(candidate.copperPlateTotalYen ?? "0", 0)}
        </span>
      ) : null}
      {candidate.allInDeltaYen ? (
        <span data-testid={`candidate-${candidate.route}-all-in-delta`}>
          すべて合算だと入力値比 {formatCurrency(candidate.allInDeltaYen, 0)}
        </span>
      ) : null}
      {overproduction ? (
        <span className="warning" data-testid={`candidate-${candidate.route}-risk`}>
          製作可能数は顧客発注の{formatNumber(overproduction.toString(), 1)}倍／在庫リスク
        </span>
      ) : null}
      {D(candidate.capacityQuantity).lt(D(candidate.adjustedQuantity)) ? (
        <span className="warning" data-testid={`candidate-${candidate.route}-capacity-shortage`}>
          製作可能数不足 {formatNumber(D(candidate.adjustedQuantity).minus(D(candidate.capacityQuantity)).toString(), 0)}枚（発注長は必要長基準）
        </span>
      ) : null}
      {D(candidate.shortagePieces ?? "0").gt(0)
        ? <span className="warning">数量不足 {formatNumber(candidate.shortagePieces, 0)}枚（{formatNumber(candidate.quantityShortfallRatio, 1)}%）</span>
        : null}
      {candidate.toleranceExceeded ? <span className="warning">許容超過（単価優先）</span> : null}
      <strong>フィルム {formatCurrency(candidate.filmTotalYen, 0)}</strong>
    </button>
  );
}

function RecommendationModal({
  serverResult,
  inputBasisSelection,
  fulfillingCandidates,
  shortageCandidates,
  nearTargetShortageCandidates,
  inputBasisEquivalent,
  shortagePlansVisible,
  onToggleShortagePlans,
  onSelect,
  onRestore,
  onClose,
  selecting,
  selectionError,
  inputBasis,
}: {
  serverResult: ServerCalculation;
  inputBasisSelection: boolean;
  fulfillingCandidates: PrintCandidate[];
  shortageCandidates: PrintCandidate[];
  nearTargetShortageCandidates: PrintCandidate[];
  inputBasisEquivalent: PrintCandidate | null;
  shortagePlansVisible: boolean;
  onToggleShortagePlans: () => void;
  onSelect: (candidate: PrintCandidate) => void;
  onRestore: () => void;
  onClose: () => void;
  selecting: boolean;
  selectionError: { code: string; message: string } | null;
  inputBasis: {
    routeText: string;
    colorText: string;
    webWidthMm: number;
    multiplier: number;
    filmComposition: string;
    requiredLengthM: Decimal;
    orderLengthM: Decimal;
    surplusLengthM: Decimal;
    orderReason: string;
  };
}) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const initialFocusRef = useRef<HTMLButtonElement | null>(null);
  const selectionStatusRef = useRef<HTMLParagraphElement | null>(null);
  const previousFocusRef = useRef<Element | null>(null);
  const selectedCandidate = serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId) ?? null;
  const selectedShortageReference = Boolean(selectedCandidate && !selectedCandidate.isFulfilling);
  const inputBasisEquivalentSelected = Boolean(inputBasisEquivalent && serverResult.selectedCandidateId === inputBasisEquivalent.id);
  const comparisonCandidates = preferredComparisonCandidates(serverResult.candidates, shortagePlansVisible)
    .filter((candidate) => candidate.id !== inputBasisEquivalent?.id);

  useEffect(() => {
    previousFocusRef.current = document.activeElement;
    initialFocusRef.current?.focus({ preventScroll: true });
    const previousOverflow = document.body.style.overflow;
    const previousPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = "hidden";
    if (scrollbarWidth > 0) document.body.style.paddingRight = `${scrollbarWidth}px`;
    return () => {
      document.body.style.overflow = previousOverflow;
      document.body.style.paddingRight = previousPaddingRight;
      if (previousFocusRef.current instanceof HTMLElement) {
        previousFocusRef.current.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !selecting) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose, selecting]);

  useEffect(() => {
    if (!selecting && !selectionError) return;

    selectionStatusRef.current?.focus({ preventScroll: true });
    let restoreFocusId: ReturnType<typeof setTimeout> | undefined;
    const focusInModal = () => {
      if (modalRef.current?.isConnected && !modalRef.current.contains(document.activeElement)) {
        selectionStatusRef.current?.focus({ preventScroll: true });
      }
    };
    const focusLeftModal = (event: FocusEvent) => {
      const modal = modalRef.current;
      if (!modal || !(event.target instanceof Node) || !modal.contains(event.target)) return;
      if (event.relatedTarget instanceof Node && modal.contains(event.relatedTarget)) return;
      clearTimeout(restoreFocusId);
      restoreFocusId = setTimeout(focusInModal, 0);
    };
    const focusOutsideModal = (event: FocusEvent) => {
      const modal = modalRef.current;
      if (!modal || !(event.target instanceof Node) || modal.contains(event.target)) return;
      focusInModal();
    };

    document.addEventListener("focusout", focusLeftModal, true);
    document.addEventListener("focusin", focusOutsideModal, true);
    return () => {
      clearTimeout(restoreFocusId);
      document.removeEventListener("focusout", focusLeftModal, true);
      document.removeEventListener("focusin", focusOutsideModal, true);
    };
  }, [selecting, selectionError]);

  useEffect(() => {
    if (selecting) selectionStatusRef.current?.focus({ preventScroll: true });
  }, [selecting]);

  const trapTabFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      modalRef.current?.querySelectorAll<HTMLElement>([
        "a[href]",
        "area[href]",
        "button:not([disabled])",
        "input:not([disabled])",
        "select:not([disabled])",
        "textarea:not([disabled])",
        '[tabindex]:not([tabindex="-1"])',
      ].join(",")) ?? [],
    );
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === modalRef.current)) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className="recommendation-modal-overlay"
      data-testid="recommendation-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !selecting) onClose();
      }}
    >
      <div
        ref={modalRef}
        aria-modal="true"
        aria-labelledby="recommendation-modal-title"
        aria-describedby="recommendation-modal-description"
        className="recommendation-modal"
        data-testid="recommendation-modal"
        data-state={selecting ? "selecting" : "ready"}
        onKeyDown={trapTabFocus}
        role="dialog"
      >
        <header className="recommendation-modal-header">
          <div>
            <h2 id="recommendation-modal-title">フィルム調達・製造計画候補</h2>
            <p id="recommendation-modal-description" className="comparison-legend">
              D=デジタル ／ K=韓国輸入 ／ Y=国内調達
            </p>
          </div>
          <button
            ref={initialFocusRef}
            type="button"
            className="button secondary small"
            data-testid="recommendation-modal-close"
            onClick={onClose}
            disabled={selecting}
          >
            閉じる
          </button>
        </header>

        <div className="comparison-help">
          <HoverInfo label="比較の見方" testId="comparison-guide">
            まず下の表で「すべて合算した原価」を比べてください。フィルム差額はフィルム代だけの差です。銅版・加工費を足すと不利になることがあります。
          </HoverInfo>
          <HoverInfo label="選択ルール" testId="selection-rule-guide">
            候補を選ぶと調達・製造計画とともに、選択した製造計画数量を左側の発注数・SKU数へ反映します。「元の数量へ戻る」で元の入力値計算へ復元できます。
          </HoverInfo>
        </div>

        <div className="input-basis-card" data-testid="modal-input-basis">
          <strong>入力条件</strong>
          <span>{inputBasis.routeText} ／ 顧客発注 {formatNumber(serverResult.originalResult.quantity, 0)}枚 ／ {inputBasis.colorText}</span>
          <span>パウチ仕様と計算パラメータは、この入力値基準から候補を生成しています。</span>
        </div>

        <section className="modal-comparison-region">
          <h3 id="all-in-comparison-title">すべて合算した原価比較</h3>
          <div
            aria-labelledby="all-in-comparison-title"
            className="comparison-table-wrap"
            data-testid="all-in-comparison"
            role="region"
            tabIndex={0}
          >
            <table className="table comparison-table">
              <thead>
                <tr>
                  <th scope="col">方法</th>
                  <th scope="col">製造数</th>
                  <th scope="col">フィルム</th>
                  <th scope="col">銅版</th>
                  <th scope="col">すべて合算</th>
                  <th scope="col">合算 / 枚</th>
                  <th scope="col">入力値との差</th>
                  <th scope="col">注意</th>
                </tr>
              </thead>
              <tbody>
                <tr data-testid="comparison-input">
                  <th scope="row">発注計画／{inputBasis.routeText}</th>
                  <td>{formatNumber(serverResult.originalResult.quantity, 0)}枚</td>
                  <td>{formatCurrency(serverResult.originalResult.film.filmTotal, 0)}</td>
                  <td>{formatCurrency(serverResult.originalResult.copperPlateCost, 0)}</td>
                  <td>{formatCurrency(serverResult.originalResult.costTotal, 0)}</td>
                  <td>{formatCurrency(serverResult.originalResult.totalCostPerPiece, 2)}</td>
                  <td>基準</td>
                  <td>入力した発注数の計算</td>
                </tr>
                {comparisonCandidates.map((candidate) => (
                  <tr key={candidate.id} data-testid={`comparison-${candidate.route}`}>
                    <th scope="row">{candidateRouteText(candidate)}</th>
                    <td>{formatNumber(candidate.adjustedQuantity, 0)}枚</td>
                    <td>{formatCurrency(candidate.filmTotalYen, 0)}</td>
                    <td>{formatCurrency(candidate.copperPlateTotalYen ?? "0", 0)}</td>
                    <td>{formatCurrency(candidate.allInTotalCostYen ?? "0", 0)}</td>
                    <td>{formatCurrency(candidate.allInCostPerPieceYen ?? "0", 2)}</td>
                    <td>{formatCurrency(candidate.allInDeltaYen ?? "0", 0)}</td>
                    <td>{comparisonRisk(candidate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {selectionError ? (
          <div aria-live="assertive" id="candidate-selection-error" role="alert" data-testid="candidate-selection-error">
            <strong>候補を反映できませんでした。</strong>
            <p>{selectionError.message}</p>
          </div>
        ) : null}
        <p
          ref={selectionStatusRef}
          aria-live={selecting ? "assertive" : undefined}
          className={selecting ? "selection-progress" : "visually-hidden"}
          data-testid={selecting ? "candidate-selection-progress" : "candidate-selection-status"}
          role={selecting ? "status" : undefined}
          tabIndex={-1}
        >
          {selecting ? "選択を反映しています…" : ""}
        </p>

        <div className="recommendation-grid">
          <button
            type="button"
            data-testid="input-basis-card"
            className={(inputBasisSelection || inputBasisEquivalentSelected) ? "recommendation-card selected" : "recommendation-card"}
            onClick={onRestore}
            disabled={selecting}
          >
            {(inputBasisSelection || inputBasisEquivalentSelected) ? <span className="selection-status card-selection-status">選択中</span> : null}
            <span className="recommendation-label">
              発注計画 / {inputBasis.routeText}
              {inputBasisEquivalent?.recommended ? <em>推奨</em> : <em>参考</em>}
            </span>
            {inputBasisEquivalent ? (
              <span className="selection-tag">入力値と同一発注／{inputBasisEquivalent.selectionTag}</span>
            ) : null}
            <span>原反 {formatNumber(inputBasis.webWidthMm)}mm{inputBasis.multiplier > 1 ? ` ×${inputBasis.multiplier}` : ""} ／ フィルム {inputBasis.filmComposition}</span>
            <span>
              必要 {formatNumber(inputBasis.requiredLengthM.toString(), 0)}m ／ 発注 {formatNumber(inputBasis.orderLengthM.toString(), 0)}m ／ 余剰 {formatNumber(inputBasis.surplusLengthM.toString(), 0)}m
            </span>
            <span>
              顧客 {formatNumber(serverResult.originalResult.quantity, 0)}枚 ／ 製作可能 {formatNumber(serverResult.originalResult.film.actualQuantity, 0)}枚 ／ 計画 {formatNumber(serverResult.originalResult.quantity, 0)}枚
            </span>
            <span>{inputBasisEquivalent?.orderReason ?? inputBasis.orderReason}</span>
            {D(serverResult.originalResult.film.actualQuantity).lt(serverResult.originalResult.quantity) ? <span className="warning">不足のため参考</span> : null}
            <span>押すと入力した発注数量の計算へ戻ります。候補の製造計画数は左側入力を変更しません。</span>
            <strong>フィルム {formatCurrency(serverResult.originalResult.film.filmTotal, 0)}</strong>
          </button>
          {fulfillingCandidates.map((candidate) => (
            <RecommendationCandidateCard
              key={candidate.id}
              candidate={candidate}
              selected={serverResult.selectedCandidateId === candidate.id}
              pending={selecting}
              onSelect={onSelect}
            />
          ))}
          {nearTargetShortageCandidates.map((candidate) => (
            <RecommendationCandidateCard
              key={candidate.id}
              candidate={candidate}
              selected={serverResult.selectedCandidateId === candidate.id}
              pending={selecting}
              onSelect={onSelect}
            />
          ))}
        </div>

        {shortageCandidates.length ? (
          <div className="shortage-plans">
            <button
              type="button"
              className="button secondary small"
              data-testid="shortage-plans-toggle"
              aria-expanded={shortagePlansVisible}
              onClick={onToggleShortagePlans}
              disabled={selecting || selectedShortageReference}
            >
              {selectedShortageReference ? "不足プラン選択中" : shortagePlansVisible ? "不足プランを隠す" : "不足プランを比較する"}
            </button>
            <p className="help">
              顧客発注に届かない小さいまとめ購入です。費用は安く見えても全数は製造できないため、参考として比較します。
            </p>
            {shortagePlansVisible ? (
              <div className="recommendation-grid">
                {shortageCandidates.map((candidate) => (
                  <RecommendationCandidateCard
                    key={candidate.id}
                    candidate={candidate}
                    selected={serverResult.selectedCandidateId === candidate.id}
                    pending={selecting}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function targetMarginsForPrintingMethod(printingMethod: PrintingMethod, effectiveMargin: string): string[] {
  const seen = new Set<number>();
  return [...MARGIN_OPTIONS[printingMethod], effectiveMargin]
    .filter((value) => {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || numeric <= 0 || numeric >= 1 || seen.has(numeric)) return false;
      seen.add(numeric);
      return true;
    })
    .sort((a, b) => Number(a) - Number(b));
}

function nonQuantityCalculationJson(input: CalculationInput) {
  const { spec, quantity: _quantity, ...rest } = input;
  const { skuQuantities: _skuQuantities, ...nonQuantitySpec } = spec;
  return JSON.stringify({ spec: nonQuantitySpec, ...rest });
}

async function calculateRecommendations(input: CalculationInput) {
  const request: CalculationInput = {
    ...input,
    recommendationMode: true,
    selectedCandidateId: "",
    selectedCandidateTargetMargins: input.targetMargins,
  };
  const { response, payload } = await postCalculationWithTimeout(request);
  if (!response.ok) throw new Error(payload.error ?? "calculation_failed");
  const projection = returnedProjectionFrom(payload);
  if (projection) {
    const redacted: RedactedCalculation = {
      projection,
      originalRequest: request,
      request,
      selectedCandidateId: projection.selectedCandidateId,
    };
    return { calculation: null, redacted };
  }
  if (
    !isCostResult(payload.result)
    || !isCostResult(payload.originalResult)
    || !Array.isArray(payload.candidates)
    || payload.candidates.length === 0
    || !payload.candidates.every(isPrintCandidate)
  ) {
    throw new Error("calculation_response_invalid");
  }
  const originalResult = payload.originalResult;
  if (originalResult.printingMethod !== input.printingMethod || payload.result.printingMethod !== input.printingMethod) {
    throw new Error("calculation_basis_mismatch");
  }
  const inputJson = JSON.stringify(input);
  const requestNonQuantityJson = nonQuantityCalculationJson(input);
  const calculation: ServerCalculation = {
    result: originalResult,
    originalResult,
    candidates: payload.candidates,
    inputJson,
    requestNonQuantityJson,
    selectedCandidateId: "",
    originalQuantity: input.quantity,
    originalSkuQuantities: input.spec.skuQuantities,
    originalInputJson: inputJson,
    originalRequestNonQuantityJson: requestNonQuantityJson,
    originalPrintingMethod: input.printingMethod,
    calculationRequest: request,
    originalCalculationRequest: request,
    pricingSnapshot: issuancePricingSnapshotFromPayload(payload) ?? undefined,
  };
  return { calculation, redacted: null };
}

type HoverInfoProps = {
  label: string;
  testId?: string;
  children: React.ReactNode;
};

function HoverInfo({ label, testId, children }: HoverInfoProps) {
  const descriptionId = `hover-info-${label.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase()}`;
  return (
    <span
      className="hover-info"
      tabIndex={0}
      role="note"
      aria-label={label}
      aria-describedby={descriptionId}
      data-testid={testId}
    >
      <span className="hover-info-trigger" aria-hidden="true">{label}</span>
      <span className="hover-info-tooltip" id={descriptionId} role="tooltip">
        {children}
      </span>
    </span>
  );
}

const parameterGroups = [
  {
    title: "加工・固定費",
    fields: [
      { key: "laborPerHour", label: "人件費 / 時間 (円)", value: (params: CostParameters) => params.laborPerHour },
      { key: "productionSpeedPerMinute", label: "生産速度 (枚/分・1連基準)", value: (params: CostParameters) => params.productionSpeedPerMinute },
      { key: "inspectionSpeed", label: "検品速度 (枚/h)", value: (params: CostParameters) => params.inspectionSpeed },
      { key: "setupTime", label: "段取り時間 (h)", value: (params: CostParameters) => params.setupTime },
      { key: "cleanupTime", label: "清掃時間 (h)", value: (params: CostParameters) => params.cleanupTime },
      { key: "customPouchCharge", label: "カスタム費用 (円)", value: (params: CostParameters) => params.customPouchCharge },
      { key: "sellerProfitRate", label: "供給価格調整率 (%)", value: (params: CostParameters) => formatNumber(Number(params.sellerProfitRate) * 100, 3) },
    ] as const,
  },
  {
    title: "フィルム",
    fields: [
      { key: "lossRate", label: "フィルムロス率 (%)", value: (params: CostParameters) => formatNumber(Number(params.lossRate) * 100, 3) },
      { key: "lossMinM", label: "最小ロス (m)", value: (params: CostParameters) => params.lossMinM },
      { key: "domesticShippingPerTrip", label: "国内配送費 / 回 (円)", value: (params: CostParameters) => params.domesticShippingPerTrip },
      { key: "overseasShippingPerTrip", label: "海外配送費 / 回 (円)", value: (params: CostParameters) => params.overseasShippingPerTrip },
      { key: "customsThreshold", label: "通関料閾値 (円)", value: (params: CostParameters) => params.customsThreshold },
      { key: "customsHighCharge", label: "閾値超過時通関料 (円)", value: (params: CostParameters) => params.customsHighCharge },
      { key: "customsPerTrip", label: "通関料 / 回 (円)", value: (params: CostParameters) => params.customsPerTrip },
    ] as const,
  },
  {
    title: "バルク・試験",
    fields: [
      { key: "bulkLossRate", label: "バルクロス率 (%)", value: (params: CostParameters) => formatNumber(Number(params.bulkLossRate) * 100, 3) },
      { key: "fillTestRuns", label: "テスト充填回数 (回)", value: (params: CostParameters) => params.fillTestRuns },
      { key: "hopperInitialChargeMl", label: "ホッパ初期投入 (g・比重1)", value: (params: CostParameters) => params.hopperInitialChargeMl },
      { key: "pressureInitialChargeMl", label: "加圧初期投入 (g・比重1)", value: (params: CostParameters) => params.pressureInitialChargeMl },
    ] as const,
  },
];

export default function QuotationPage({
  userRole = "user",
  kanaiMasterAccess = false,
}: { userRole?: "admin" | "user"; kanaiMasterAccess?: boolean } = {}) {
  const initialSize = sizeMaster["round-50x60"];
  const [form, setForm] = useState({
    sizeKey: "round-50x60" as SizeKey,
    custom: false,
    widthMm: "50",
    lengthMm: "60",
    quantity: "10000",
    connected: "1" as "1" | "2" | "3" | "4",
    method: "hopper" as "hopper" | "pressure",
    lanes: "4",
    printingMethod: "digital" as PrintingMethod,
    bulkPrice: "0",
    setupCost: "0",
    setupQuantity: "1",
    chambers: [] as { name: string; fill: string; price: string }[],
    chamberLiquidsEnabled: false,
    skuCount: "1",
    skus: [
      { name: "", bulkName: "充填物1", bulkUnitPrice: "0", quantity: "10000", fillMl: "3", colorCount: "4", chamberNames: [] as string[] },
    ],
  });
  const [marginSelections, setMarginSelections] = useState(DEFAULT_MARGIN_SELECTIONS);
  const [selectedPrintingMethod, setSelectedPrintingMethod] = useState<PrintingMethod>(INPUT_PRINTING_METHOD);
  const [parameters, setParameters] = useState<CostParameters>(defaultParameters);
  const [filmUnitPricesTouched, setFilmUnitPricesTouched] = useState(false);
  const [gravureParameters, setGravureParameters] = useState<GravureRollParameters>(() => normalizeGravureParameters(defaultGravureRollParameters()));
  const [machineBreakdown, setMachineBreakdown] = useState<Record<MachineBreakdownKey, string>>(() => ({ ...MACHINE_BREAKDOWN_DEFAULTS }));
  const [serverResult, setServerResult] = useState<ServerCalculation | null>(null);
  const [redactedCalculation, setRedactedCalculation] = useState<RedactedCalculation | null>(null);
  const [calculatedAt, setCalculatedAt] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [calculationError, setCalculationError] = useState<{ code: string; message: string } | null>(null);
  const [recommendationModalOpen, setRecommendationModalOpen] = useState(false);
  const [selectionError, setSelectionError] = useState<{ code: string; message: string } | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [kMasterApplied, setKMasterApplied] = useState(false);
  const [kMasterUnavailable, setKMasterUnavailable] = useState(false);
  const [kMasterReady, setKMasterReady] = useState(!kanaiMasterAccess);
  const [shortagePlansOpen, setShortagePlansOpen] = useState(false);
  const [redactedCompareOpen, setRedactedCompareOpen] = useState(false);
  const requestOrderRef = useRef(0);
  const latestFormRef = useRef(form);
  const [simulatorStateLoaded, setSimulatorStateLoaded] = useState(false);
  const [productionSpeedManual, setProductionSpeedManual] = useState(false);
  const [liquidMaster, setLiquidMaster] = useState<LiquidMasterItem[]>([]);
  const [liquidDraft, setLiquidDraft] = useState({ name: "", unitPriceYen: "", memo: "" });

  useLayoutEffect(() => { latestFormRef.current = form; }, [form]);

  useEffect(() => {
    queueMicrotask(() => {
      try {
        const raw = sessionStorage.getItem(SIMULATOR_STATE_KEY);
        if (raw) {
          const saved = JSON.parse(raw) as {
            form?: Partial<typeof form> & { targetMargin?: string; customMargin?: string };
            marginSelections?: Record<PrintingMethod, MarginSelection>;
            parameters?: Partial<CostParameters>;
            gravureParameters?: Partial<GravureRollParameters>;
            machineBreakdown?: Partial<Record<MachineBreakdownKey, string>>;
            productionSpeedManual?: boolean;
            filmUnitPricesTouched?: boolean;
            serverResult?: ServerCalculation & { originalTargetMargin?: string; originalTargetMarginMode?: string };
            calculatedAt?: string | null;
          };
          const savedForm = saved.form;
          if (savedForm) {
            const { targetMargin: _targetMargin, customMargin: _customMargin, ...savedInputs } = savedForm;
            setForm((old) => ({
              ...old,
              ...normalizeLegacySizeSelection(savedInputs),
              // Candidate display state must never overwrite the customer's
              // input basis. The simulator intentionally starts as digital and
              // exposes gravure only through recommendation candidates.
              printingMethod: INPUT_PRINTING_METHOD,
            }));
          }
          if (saved.marginSelections) {
            setMarginSelections({ ...DEFAULT_MARGIN_SELECTIONS, ...saved.marginSelections });
          } else if (savedForm) {
            const selectedGravure = saved.serverResult?.selectedCandidateId && saved.serverResult.result.printingMethod === "gravure";
            setMarginSelections({
              digital: selectedGravure ? legacyMarginSelection(
                "digital",
                saved.serverResult?.originalTargetMarginMode === "custom" ? "custom" : saved.serverResult?.originalTargetMargin,
                saved.serverResult?.originalTargetMargin,
              ) : legacyMarginSelection("digital", savedForm.targetMargin, savedForm.customMargin),
              gravure: selectedGravure
                ? legacyMarginSelection("gravure", savedForm.targetMargin, savedForm.customMargin)
                : DEFAULT_MARGIN_SELECTIONS.gravure,
            });
          }
          if (saved.parameters) setParameters((old) => ({ ...old, ...saved.parameters }));
          // 旧既定値で保存されたセッションは現行の既定値（2026-12: ￥285,400）へ置き換える。
          if (["400000", "220000", "270000"].includes(saved.parameters?.customPouchCharge ?? "")) {
            setParameters((old) => ({ ...old, customPouchCharge: defaultParameters.customPouchCharge }));
          }
          if (saved.gravureParameters) setGravureParameters(normalizeGravureParameters(saved.gravureParameters));
          if (saved.machineBreakdown) setMachineBreakdown((old) => ({ ...old, ...saved.machineBreakdown }));
          if (typeof saved.productionSpeedManual === "boolean") {
            setProductionSpeedManual(saved.productionSpeedManual);
          } else if (saved.parameters?.productionSpeedPerMinute) {
            setProductionSpeedManual(true);
          }
          if (typeof saved.filmUnitPricesTouched === "boolean") {
            setFilmUnitPricesTouched(saved.filmUnitPricesTouched);
          } else if (saved.parameters?.filmUnitPrices) {
            const savedPrices = saved.parameters.filmUnitPrices;
            setFilmUnitPricesTouched((["lte570", "571to740"] as const).some((band) => (
              (["500", "1000", "1500"] as const).some((tier) => savedPrices[band]?.[tier] !== undefined
                && savedPrices[band][tier] !== defaultParameters.filmUnitPrices[band][tier])
            )));
          }
          // 入力条件のみ復元する。候補はY/Kマスター更新で無効化できるため、
          // 古いサーバー計算結果を復元すると過去単価の推薦カードが表示される。
          // 候補は必ず「サーバーで再計算する」で現行マスターから作り直す。
          sessionStorage.removeItem(QUOTATION_DRAFT_KEY);
          sessionStorage.removeItem(SIMULATOR_STALE_STATUS_KEY);
        }
      } catch {
        // 저장 상태가 손상된 경우 기본값을 유지한다.
      } finally {
        setLiquidMaster(loadLiquidMaster());
        setSimulatorStateLoaded(true);
      }
    });
  }, []);

  // Seven never calls Y/K admin APIs. Only the server-verified Kanai prop can
  // enable this read-only master synchronization.
  useEffect(() => {
    if (!kanaiMasterAccess) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/film-prices/gravure/k");
        if (cancelled) return;
        if (!response.ok) {
          setKMasterUnavailable(true);
          return;
        }
        const payload = await response.json() as { parameterSets?: Array<{ effectiveFrom?: string; effectiveTo?: string; supersededById?: number | null; derived?: Partial<GravureRollParameters> }> };
        const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Tokyo" });
        const active = payload.parameterSets?.find((row) => row.derived
          && row.supersededById == null
          && (!row.effectiveFrom || row.effectiveFrom <= today)
          && (!row.effectiveTo || row.effectiveTo >= today));
        if (!active) setKMasterUnavailable(true);
        if (active?.derived) {
          setGravureParameters(normalizeGravureParameters(active.derived));
          setKMasterApplied(true);
        }
      } catch {
        if (!cancelled) setKMasterUnavailable(true);
      } finally {
        if (!cancelled) setKMasterReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [kanaiMasterAccess]);

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((old) => ({ ...old, [key]: value }));
  const patchForm = (patch: Partial<typeof form>) => setForm((old) => ({ ...old, ...patch }));
  const connectedChambersForSizeKey = (sizeKey: SizeKey): "1" | "2" | "3" | "4" => {
    if (sizeKey === "round-60x80-2") return "2";
    if (sizeKey === "round-70x120-3") return "3";
    return "1";
  };
  const standardSize = standardSizeMasterForSpec({
    sizeKey: form.sizeKey,
    connectedChambers: Number(form.connected) as 1 | 2 | 3 | 4,
  });
  const dimensionMismatch = !form.custom && (form.widthMm !== standardSize.widthMm || form.lengthMm !== standardSize.lengthMm);
  const customDimensionsValid = isPositiveDecimalInput(form.widthMm) && isPositiveDecimalInput(form.lengthMm);
  const effectiveSize = form.custom && customDimensionsValid
    ? deriveCustomSizeMaster(standardSize, form.widthMm, form.lengthMm)
    : standardSize;
  const activePrintingMethod: PrintingMethod = redactedCalculation
    ? redactedCalculation.projection.printingMethod === "gravure" ? "gravure" : INPUT_PRINTING_METHOD
    : selectedPrintingMethod;
  const marginSelection = marginSelections[activePrintingMethod];
  const effectiveMargin = marginRate(marginSelection);
  const marginValid = Number(effectiveMargin) > 0 && Number(effectiveMargin) < 1;
  const setMarginSelection = (patch: Partial<MarginSelection>) => setMarginSelections((old) => ({
    ...old, [activePrintingMethod]: { ...old[activePrintingMethod], ...patch },
  }));
  const marginOptions = MARGIN_OPTIONS[activePrintingMethod];
  const targetMarginList = useMemo(
    () => targetMarginsForPrintingMethod(activePrintingMethod, effectiveMargin),
    [activePrintingMethod, effectiveMargin],
  );
  const skuCount = Number(form.skuCount);
  const skuInputsReady = Number.isInteger(skuCount) && skuCount > 0
    && form.skus.every((sku) => Boolean((sku.bulkName || sku.name).trim()));
  const skuQuantitySum = form.skus.reduce((total, sku) => total + (isNumericInput(sku.quantity) ? Number(sku.quantity) : 0), 0);
  const skuQuantitiesValid = form.skus.length === skuCount
    && form.skus.every((sku) => isPositiveDecimalInput(sku.quantity) && Number.isInteger(Number(sku.quantity))
      && isPositiveDecimalInput(sku.fillMl) && isNonNegativeDecimalInput(sku.colorCount))
    && skuQuantitySum === Number(form.quantity);
  const weightedAvgFill = skuQuantitySum > 0
    ? form.skus.reduce((total, sku) => total + (isNumericInput(sku.quantity) && isNumericInput(sku.fillMl) ? Number(sku.quantity) * Number(sku.fillMl) : 0), 0) / skuQuantitySum
    : 0;
  const connectedCount = Number(form.connected) || 1;
  // 실별 상이 액체는 옵트인. OFF면 SKU 충진량 하나로 전 실 동일 입력(이중 입력 방지).
  const chamberConfigActive = connectedCount >= 2 && form.chamberLiquidsEnabled && form.chambers.length === connectedCount;
  const chamberFillsValid = chamberConfigActive
    && form.chambers.every((chamber) => isPositiveDecimalInput(chamber.fill) && isNonNegativeDecimalInput(chamber.price));
  const chamberFillNumbers = chamberConfigActive ? form.chambers.map((chamber) => Number(chamber.fill) || 0) : [];
  const chamberTotalFill = chamberFillNumbers.reduce((total, fill) => total + fill, 0);
  const chamberMaxFill = chamberFillNumbers.length ? Math.max(...chamberFillNumbers) : 0;
  const chamberAvgFill = chamberFillNumbers.length ? chamberTotalFill / chamberFillNumbers.length : 0;
  // 실 구성 사용 시 생산속도는 최대 충전량(병목) 기준.
  const recommendedProductionSpeed = defaultProductionSpeedForSpec({
    sizeKey: form.sizeKey,
    isCustom: form.custom,
    customWidthMm: form.widthMm,
    customLengthMm: form.lengthMm,
    fillMlPerChamber: chamberConfigActive
      ? String(chamberMaxFill > 0 ? chamberMaxFill : 3)
      : String(weightedAvgFill > 0 ? weightedAvgFill : 3),
  });
  const effectiveProductionSpeedInput = productionSpeedManual
    ? parameters.productionSpeedPerMinute
    : String(recommendedProductionSpeed);
  const effectiveParameters = useMemo(() => ({
    ...parameters,
    productionSpeedPerMinute: effectiveProductionSpeedInput,
  }), [parameters, effectiveProductionSpeedInput]);
  const skuDisplayName = useCallback((index: number) => (
    (form.skus[index]?.bulkName || form.skus[index]?.name || "").trim() || `充填物${index + 1}`
  ), [form.skus]);
  const normalizedGravureParameters = normalizeGravureParameters(gravureParameters);
  const positive = customDimensionsValid
    && isPositiveDecimalInput(form.quantity)
    && isPositiveDecimalInput(form.lanes)
    && isNonNegativeDecimalInput(form.bulkPrice)
    && (!chamberConfigActive || chamberFillsValid)
    && positiveParameters(effectiveParameters)
    && (activePrintingMethod !== "gravure" || positiveGravureParameters(normalizedGravureParameters))
    && skuQuantitiesValid;
  const blocker = !skuInputsReady || !skuQuantitiesValid || dimensionMismatch || !marginValid || !positive || !kMasterReady;

  const spec = useCallback((): PouchSpec => ({
    sizeKey: form.sizeKey,
    customWidthMm: form.widthMm,
    customLengthMm: form.lengthMm,
    fillMlPerChamber: chamberConfigActive
      ? (chamberAvgFill > 0 ? chamberAvgFill.toString() : "3")
      : (weightedAvgFill > 0 ? weightedAvgFill.toString() : "3"),
    connectedChambers: Number(form.connected) as 1 | 2 | 3 | 4,
    fillingMethod: form.method,
    fillingLanes: Number(form.lanes),
    isCustom: form.custom,
    colorCount: Number(form.skus[0]?.colorCount ?? 0),
    bulkUnitPrice: chamberConfigActive && form.chambers[0] && isNonNegativeDecimalInput(form.chambers[0].price)
      ? form.chambers[0].price
      : form.bulkPrice,
    setupCost: form.setupCost,
    setupQuantity: form.setupQuantity,
    ...(chamberConfigActive && chamberFillsValid ? {
      chambers: form.chambers.map((chamber) => ({
        liquidName: chamber.name,
        fillMl: chamber.fill,
        bulkUnitPrice: chamber.price,
      })),
    } : {}),
    skuCount,
    skuQuantities: form.skus.map((sku) => sku.quantity),
    skuNames: form.skus.map((sku) => sku.name),
    skuBulkNames: form.skus.map((sku, index) => sku.bulkName || (index === 0 ? skuDisplayName(0) : form.skus[0]?.bulkName || skuDisplayName(0))),
    skuBulkUnitPrices: form.skus.map((sku) => sku.bulkUnitPrice || form.bulkPrice),
    skuFillMlPerChamber: form.skus.map((sku) => sku.fillMl),
    skuColorCounts: form.skus.map((sku) => sku.colorCount),
    ...(chamberConfigActive && chamberFillsValid ? {
      skuChambers: form.skus.map((sku) => form.chambers.map((chamber, roomIndex) => ({
        liquidName: sku.chamberNames[roomIndex] || chamber.name,
        fillMl: chamber.fill,
        bulkUnitPrice: chamber.price,
      }))),
      skuBulkRoomNames: form.skus.map((sku) => form.chambers.map((chamber, roomIndex) => (
        sku.chamberNames[roomIndex] || chamber.name
      ))),
    } : {}),
  }), [form, skuCount, skuDisplayName, weightedAvgFill, chamberConfigActive, chamberFillsValid, chamberAvgFill]);
  const copperPlateColorTotal = form.skus.reduce(
    (total, sku) => total + (isNonNegativeDecimalInput(sku.colorCount) ? Math.ceil(Number(sku.colorCount)) : 0),
    0,
  );

  const setParameter = (
    key: "lossRate" | "lossMinM" | "digitalFilmMinSkuM" | "digitalFilmMinTotalM" | "domesticShippingPerTrip" | "overseasShippingPerTrip" | "customsThreshold" | "customsHighCharge" | "customsPerTrip" | "bulkLossRate" | "fillTestRuns" | "hopperInitialChargeMl" | "pressureInitialChargeMl" | "laborPerHour" | "machineChargePerHour" | "productionSpeedPerMinute" | "inspectionSpeed" | "setupTime" | "cleanupTime" | "customPouchCharge" | "sellerProfitRate",
    rawValue: string,
    mode: "percent" | "value",
  ) => {
    if (key === "productionSpeedPerMinute") setProductionSpeedManual(true);
    setParameters((old) => ({ ...old, [key]: mode === "percent" ? formatNumber(Number(rawValue) / 100, 6) : rawValue }));
  };

  const setFilmUnitPrice = (band: "lte570" | "571to740", lengthBand: "500" | "1000" | "1500", rawValue: string) => {
    setFilmUnitPricesTouched(true);
    setParameters((old) => ({ ...old, filmUnitPrices: { ...old.filmUnitPrices, [band]: { ...old.filmUnitPrices[band], [lengthBand]: rawValue } } }));
  };

  const setMachineBreakdownField = (key: MachineBreakdownKey, rawValue: string) => {
    setMachineBreakdown((old) => {
      const next = { ...old, [key]: rawValue };
      if (machineBreakdownBasisValid(next)) {
        const charge = machineChargeFromBasisValues(next);
        setParameters((oldParams) => ({ ...oldParams, machineChargePerHour: charge }));
      }
      return next;
    });
  };
  const machineBreakdownValid = machineBreakdownBasisValid(machineBreakdown);
  const machineChargeFromBreakdown = machineBreakdownValid ? machineChargeFromBasisValues(machineBreakdown) : null;
  const annualDepreciation = machineBreakdownValid ? D(machineBreakdown.acquisitionCostYen).div(machineBreakdown.usefulLifeYears) : null;
  const annualElectricity = machineBreakdownValid ? D(machineBreakdown.annualElectricityKwh).times(machineBreakdown.electricityUnitPriceYen) : null;
  const depreciationPerHour = machineBreakdownValid ? D(machineBreakdown.acquisitionCostYen).div(machineBreakdown.usefulLifeYears).div(machineBreakdown.annualOperatingHours) : null;
  const electricityPerHour = machineBreakdownValid ? D(machineBreakdown.annualElectricityKwh).times(machineBreakdown.electricityUnitPriceYen).div(machineBreakdown.annualOperatingHours) : null;

  const requestParameters = useMemo(() => {
    if (filmUnitPricesTouched) return effectiveParameters;
    const { filmUnitPrices: _adminMasterPrices, ...parametersWithoutFilmPrices } = effectiveParameters;
    return parametersWithoutFilmPrices;
  }, [effectiveParameters, filmUnitPricesTouched]);

  const calculationInput = useMemo(() => ({
    spec: spec(),
    quantity: form.quantity,
    printingMethod: activePrintingMethod,
    targetMargins: targetMarginList,
    parameters: requestParameters,
    gravureParameters: normalizedGravureParameters,
  }), [spec, form.quantity, activePrintingMethod, targetMarginList, requestParameters, normalizedGravureParameters]);

  const basisTargetMargins = targetMarginsForPrintingMethod(INPUT_PRINTING_METHOD, marginRate(marginSelections[INPUT_PRINTING_METHOD]));
  const basisCalculationInput: CalculationInput = {
    ...calculationInput,
    printingMethod: INPUT_PRINTING_METHOD,
    targetMargins: basisTargetMargins,
  };
  const basisInputJson = JSON.stringify(basisCalculationInput);
  const selectedRecommendation = serverResult?.selectedCandidateId
    ? serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId) ?? null
    : null;
  const nonQuantityInput = nonQuantityCalculationJson(calculationInput);
  // Selecting a candidate makes its manufacturable plan the new input basis.
  // The original quantity remains available for the "return to original input"
  // card, but the left-side form follows the selected plan quantity.
  const selectedQuantitiesMatchForm = !selectedRecommendation || (
    parseDecimal(form.quantity)?.eq(selectedRecommendation.adjustedQuantity) === true
    && form.skus.every((sku, index) => (
      parseDecimal(sku.quantity)?.eq(selectedRecommendation.adjustedSkuQuantities[index] ?? selectedRecommendation.adjustedQuantity) === true
    ))
  );
  const staleResult = serverResult !== null && (
    selectedRecommendation
      ? !selectedQuantitiesMatchForm || serverResult.requestNonQuantityJson !== nonQuantityInput
      : serverResult.inputJson !== basisInputJson
  );
  const previousCandidateMargins = serverResult?.calculationRequest?.selectedCandidateTargetMargins;
  const repriceSelectedCandidate = selectedRecommendation && selectedQuantitiesMatchForm && (
    !staleResult || (previousCandidateMargins && serverResult?.requestNonQuantityJson === nonQuantityCalculationJson({
      ...calculationInput,
      targetMargins: previousCandidateMargins,
    }))
  );

  const writeChecklistSnapshot = useCallback((
    result: CostResult,
    skuOverride?: {
      name: string;
      quantity: string;
      fillMl: string;
      colorCount: string;
      requiredLengthM?: string;
      orderLengthM?: string;
    }[],
  ) => {
    const preliminarySnapshot = buildCalculationChecklistSnapshot(result, {
      quotationNumber: "保存前",
      printingMethod: result.printingMethod,
      sourceHash: result.audit.resultJsonSha256,
      resultHash: result.audit.resultJsonSha256,
      widthMm: form.widthMm,
      lengthMm: form.lengthMm,
      parameters: effectiveParameters,
      filmComposition: "PET12+AL7+PET12+LLDPE50",
      webWidthMm: activeMaterialWidthMm(result, effectiveSize.webWidthMm) ?? effectiveSize.webWidthMm,
      lanes: effectiveSize.lanes,
      pitchMm: D(effectiveSize.lengthMm).plus(effectiveSize.pitchAddMm).toString(),
      pitchAddMm: effectiveSize.pitchAddMm,
      prodMultiplier: effectiveSize.prodMultiplier,
      colorCount: Math.max(...form.skus.map((sku) => Number(sku.colorCount) || 0)),
      skus: (skuOverride ?? (form.skus.map((sku) => ({
        name: sku.bulkName || sku.name,
        quantity: sku.quantity,
        fillMl: sku.fillMl,
        colorCount: sku.colorCount,
      })) as ChecklistSkuContext[])).map((sku: ChecklistSkuContext, index) => ({
        name: sku.name || `充填物${index + 1}`,
        quantity: sku.quantity,
        fillMl: sku.fillMl,
        colorCount: sku.colorCount,
        requiredLengthM: sku.requiredLengthM,
        orderLengthM: sku.orderLengthM,
      })),
      lossRate: parameters.lossRate,
      bulkUnitPrice: form.bulkPrice,
      setupCost: form.setupCost,
      setupQuantity: form.setupQuantity,
      gravureParameters: normalizedGravureParameters,
    });
    const checklistSnapshotJson = JSON.stringify(preliminarySnapshot);
    sessionStorage.setItem(CURRENT_CHECKLIST_SNAPSHOT_KEY, checklistSnapshotJson);
    localStorage.setItem("pouch-current-checklist-snapshot-persistent-v1", checklistSnapshotJson);
  }, [effectiveParameters, effectiveSize, form.bulkPrice, form.lengthMm, form.setupCost, form.setupQuantity, form.skus, form.widthMm, normalizedGravureParameters, parameters.lossRate]);

  // 候補を取得している間もフォームは編集できる。送信時のフォームにだけ結果を反映する。
  const isCurrentCalculation = (requestOrder: number) =>
    requestOrder === requestOrderRef.current && latestFormRef.current === form;

  const applyCandidateQuantities = (quantity: string, skuQuantities: readonly string[]) => {
    setForm((current) => {
      if (current !== form) return current;
      return {
        ...current,
        quantity,
        skus: current.skus.map((sku, index) => ({ ...sku, quantity: skuQuantities[index] ?? quantity })),
      };
    });
  };

  const selectCandidate = async (
    candidate: PrintCandidate,
    reprice = false,
    refreshedBasis?: ServerCalculation,
  ) => {
    const basis = refreshedBasis ?? serverResult;
    if (!basis || (!refreshedBasis && (pending || selecting))) return;
    // Candidate selection is a review step. Navigation to /quote is always
    // explicit; both full and redacted responses must remain on this route.
    if (!reprice && basis.selectedCandidateId === candidate.id) {
      setRecommendationModalOpen(false);
      return;
    }
    const selectingShortageReference = !candidate.isFulfilling;
    const requestOrder = ++requestOrderRef.current;
    setPending(true);
    setSelecting(true);
    setCalculationError(null);
    setSelectionError(null);
    try {
      const candidateTargetMargins = targetMarginsForPrintingMethod(candidate.printingMethod, marginRate(marginSelections[candidate.printingMethod]));
      // Candidate IDs are generated from the original calculation basis. Sending
      // the currently selected route would regenerate a different candidate set
      // and make return-route selections resolve to the original result again.
      // After a candidate is selected, the form follows that candidate's plan
      // quantity. Candidate IDs are still generated from the original request,
      // so route switching must continue to send that original basis.
      const candidateBasis = {
        ...(basis.originalCalculationRequest ?? basisCalculationInput),
        printingMethod: INPUT_PRINTING_METHOD,
        targetMargins: basisTargetMargins,
      };
      const calculationRequest: CalculationInput = {
        ...candidateBasis,
        recommendationMode: true,
        selectedCandidateId: candidate.id,
        selectedCandidateTargetMargins: candidateTargetMargins,
      };
      const { response, payload } = await postCalculationWithTimeout(calculationRequest);
      if (!isCurrentCalculation(requestOrder)) return;
      if (!response.ok) throw new Error(payload.error ?? "candidate_calculation_failed");
      const returnedProjection = returnedProjectionFrom(payload);
      const hasFullReturnedResult = isCostResult(payload.result)
        && isCostResult(payload.originalResult)
        && Array.isArray(payload.candidates);
      if (returnedProjection && !hasFullReturnedResult) {
        setRecommendationModalOpen(true);
        setRedactedCompareOpen(false);
        setRedactedCalculation({
          projection: returnedProjection,
          originalRequest: candidateBasis,
          request: calculationRequest,
          selectedCandidateId: candidate.id,
        });
        applyCandidateQuantities(returnedProjection.quantity, candidate.adjustedSkuQuantities);
        setCalculatedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
        return;
      }
      if (!isCostResult(payload.result) || !isCostResult(payload.originalResult)) {
        throw new Error("candidate_response_invalid");
      }
      const activeResult: CostResult = payload.result;
      const originalResult: CostResult = payload.originalResult;
      if (
        !Array.isArray(payload.candidates)
        || payload.candidates.length === 0
        || !payload.candidates.every(isPrintCandidate)
        || !payload.candidates.some((returnedCandidate) => returnedCandidate.id === candidate.id)
      ) {
        throw new Error("candidate_response_invalid");
      }
      const candidates: PrintCandidate[] = payload.candidates;
      const pricingSnapshot = issuancePricingSnapshotFromPayload(payload);
      const authoritativeCandidate = candidates.find((returnedCandidate) => returnedCandidate.id === candidate.id) ?? null;
      if (
        !authoritativeCandidate
        || authoritativeCandidate.route !== candidate.route
      ) {
        throw new Error("candidate_response_invalid");
      }
      // Candidate IDs identify user intent. The returned card is rebuilt from
      // the current Y/K master; always use the authoritative refreshed card so
      // a stale modal cannot keep an obsolete price on screen.
      candidate = authoritativeCandidate;
      const expectedAdjustedQuantity = sum(candidate.adjustedSkuQuantities.map((quantity) => D(quantity)));
      if (
        !D(candidate.adjustedQuantity).eq(expectedAdjustedQuantity)
        || activeResult.selectedCandidateId !== candidate.id
        || activeResult.printingMethod !== candidate.printingMethod
        || !D(activeResult.quantity).eq(D(candidate.adjustedQuantity))
      ) {
        throw new Error("candidate_result_mismatch");
      }
      setCalculationError(null);
      const candidateCalculationInput = {
        ...calculationInput,
        printingMethod: candidate.printingMethod,
        targetMargins: candidateTargetMargins,
      };
      const candidateNonQuantityJson = nonQuantityCalculationJson(candidateCalculationInput);
      setRecommendationModalOpen(false);
      setShortagePlansOpen(selectingShortageReference);
      setSelectedPrintingMethod(activeResult.printingMethod);
      setServerResult({
        result: activeResult,
        originalResult,
        candidates,
        inputJson: JSON.stringify(candidateBasis),
        requestNonQuantityJson: candidateNonQuantityJson,
        selectedCandidateId: candidate.id,
        originalQuantity: basis.originalQuantity ?? form.quantity,
        originalSkuQuantities: basis.originalSkuQuantities ?? form.skus.map((sku) => sku.quantity),
        originalInputJson: basis.originalInputJson ?? basis.inputJson,
        originalRequestNonQuantityJson: basis.originalRequestNonQuantityJson ?? basis.requestNonQuantityJson,
        originalPrintingMethod: INPUT_PRINTING_METHOD,
        calculationRequest,
        originalCalculationRequest: basis.originalCalculationRequest ?? basis.calculationRequest,
        pricingSnapshot: pricingSnapshot ?? basis.pricingSnapshot,
      });
      applyCandidateQuantities(expectedAdjustedQuantity.toString(), candidate.adjustedSkuQuantities);
      const adjustedQuantities = candidate.adjustedSkuQuantities;
      const totalAdjustedQuantity = adjustedQuantities.reduce<Decimal>(
        (total, value) => total.plus(D(value)),
        D(0),
      );
      writeChecklistSnapshot(activeResult, form.skus.map((sku, index) => {
        const quantity = D(adjustedQuantities[index] ?? activeResult.quantity);
        const requiredLengthM = calculateRequiredProductionLength(effectiveSize, quantity, parameters.lossRate, Number(form.connected));
        const orderLengthM = candidate.route === "D" || candidate.route === "K" || candidate.route === "Y"
          ? D(candidateSkuOrderLengthM(candidate, index, activeResult.film.orderLengthM))
          : totalAdjustedQuantity.gt(0)
            ? D(activeResult.film.orderLengthM).times(quantity.div(totalAdjustedQuantity))
            : D(activeResult.film.orderLengthM);
        return {
          name: sku.bulkName || sku.name,
          quantity: quantity.toString(),
          fillMl: sku.fillMl,
          colorCount: sku.colorCount,
          requiredLengthM: requiredLengthM.toString(),
          orderLengthM: orderLengthM.toString(),
        };
      }));
    } catch (error) {
      if (isCurrentCalculation(requestOrder)) {
        const mappedError = calculationErrorFor(error, "candidate_calculation_failed");
        const displayError = {
          code: mappedError.code,
          message: candidateSelectionErrorMessage(mappedError.code),
        };
        if (reprice || refreshedBasis) setCalculationError(displayError);
        else setSelectionError(displayError);
        window.dispatchDebugError?.(displayError.code);
      }
    } finally {
      if (requestOrder === requestOrderRef.current) {
        setPending(false);
        setSelecting(false);
      }
    }
  };

  const clearCandidate = () => {
    if (!serverResult) return;
    // When the input-basis card is already selected, clicking it is a toggle:
    // collapse the candidate list just like clicking another selected card.
    if (!serverResult.selectedCandidateId && activePrintingMethod === INPUT_PRINTING_METHOD) {
      setRecommendationModalOpen(false);
      return;
    }
    const restoredQuantity = serverResult.originalQuantity ?? D(serverResult.originalResult.quantity).toString();
    const restoredSkuQuantities = serverResult.originalSkuQuantities
      ?? form.skus.map((_, index) => D(serverResult.originalResult.film.skuCosts[index]?.quantity ?? serverResult.originalResult.quantity).toString());
    setForm((old) => ({
      ...old,
      quantity: restoredQuantity,
      skus: old.skus.map((sku, index) => ({
        ...sku,
        quantity: restoredSkuQuantities[index] ?? restoredQuantity,
      })),
    }));
    setRecommendationModalOpen(false);
    setSelectedPrintingMethod(INPUT_PRINTING_METHOD);
    setServerResult({
      ...serverResult,
      result: serverResult.originalResult,
      selectedCandidateId: "",
      inputJson: serverResult.originalInputJson ?? serverResult.inputJson,
      requestNonQuantityJson: serverResult.originalRequestNonQuantityJson ?? serverResult.requestNonQuantityJson,
      calculationRequest: serverResult.originalCalculationRequest ?? serverResult.calculationRequest,
      originalCalculationRequest: serverResult.originalCalculationRequest ?? serverResult.calculationRequest,
    });
    if (serverResult.originalResult.audit.resultJsonSha256 !== serverResult.result.audit.resultJsonSha256) {
      writeChecklistSnapshot(serverResult.originalResult, form.skus.map((sku, index) => ({
        name: sku.bulkName || sku.name,
        quantity: restoredSkuQuantities[index] ?? restoredQuantity,
        fillMl: sku.fillMl,
        colorCount: sku.colorCount,
      })));
    }
  };

  const refreshCandidates = async () => {
    if (!serverResult || pending || selecting) return;
    const requestOrder = ++requestOrderRef.current;
    setPending(true);
    setSelecting(true);
    setSelectionError(null);
    let refreshError: string | null = null;
    try {
      const basisRequest = serverResult.originalCalculationRequest ?? serverResult.calculationRequest;
      if (!basisRequest) throw new Error("candidate_refresh_invalid");
      const request: CalculationInput = {
        ...basisRequest,
        printingMethod: INPUT_PRINTING_METHOD,
        targetMargins: targetMarginsForPrintingMethod(INPUT_PRINTING_METHOD, marginRate(marginSelections[INPUT_PRINTING_METHOD])),
        parameters: requestParameters,
        recommendationMode: true,
        selectedCandidateId: "",
        selectedCandidateTargetMargins: basisRequest.selectedCandidateTargetMargins ?? [],
      };
      const { response, payload } = await postCalculationWithTimeout(request);
      if (!isCurrentCalculation(requestOrder)) return;
      if (!response.ok) throw new Error(payload.error ?? "candidate_refresh_failed");
      if (
        !isCostResult(payload.originalResult)
        || !Array.isArray(payload.candidates)
        || payload.candidates.length === 0
        || !payload.candidates.every(isPrintCandidate)
      ) {
        refreshError = "candidate_refresh_response_invalid";
        throw new Error("candidate_refresh_response_invalid");
      }
      const originalResult: CostResult = payload.originalResult;
      const candidates: PrintCandidate[] = payload.candidates;
      const pricingSnapshot = issuancePricingSnapshotFromPayload(payload);
      setCalculationError(null);
      setCalculatedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));

      // A selected result belongs to the user's prior decision. Refreshing the
      // list must also refresh that decision when the same candidate is repriced.
      if (serverResult.selectedCandidateId) {
        const refreshedSelectedCandidate = candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId) ?? null;
        if (!refreshedSelectedCandidate) {
          setRecommendationModalOpen(true);
          setServerResult((old) => old ? {
            ...old,
            candidates,
            originalResult,
            pricingSnapshot: pricingSnapshot ?? old.pricingSnapshot,
          } : old);
          return;
        }

        const originalPrintingMethod = serverResult.originalPrintingMethod ?? INPUT_PRINTING_METHOD;
        const candidateTargetMargins = targetMarginsForPrintingMethod(
          refreshedSelectedCandidate.printingMethod,
          marginRate(marginSelections[refreshedSelectedCandidate.printingMethod]),
        );
        const selectionRequest: CalculationInput = {
          ...request,
          selectedCandidateId: refreshedSelectedCandidate.id,
          selectedCandidateTargetMargins: candidateTargetMargins,
        };
        const selectionResponse = await postCalculationWithTimeout(selectionRequest);
        if (!isCurrentCalculation(requestOrder)) return;
        if (!selectionResponse.response.ok) {
          throw new Error(selectionResponse.payload.error ?? "candidate_refresh_failed");
        }
        if (
          !isCostResult(selectionResponse.payload.result)
          || !isCostResult(selectionResponse.payload.originalResult)
          || !Array.isArray(selectionResponse.payload.candidates)
          || !selectionResponse.payload.candidates.every(isPrintCandidate)
        ) {
          throw new Error("candidate_refresh_response_invalid");
        }
        const selectedResult: CostResult = selectionResponse.payload.result;
        const refreshedOriginalResult: CostResult = selectionResponse.payload.originalResult;
        const refreshedCandidates: PrintCandidate[] = selectionResponse.payload.candidates;
        const selectionPricingSnapshot = issuancePricingSnapshotFromPayload(selectionResponse.payload);
        const selectionNonQuantityJson = nonQuantityCalculationJson({
          ...calculationInput,
          printingMethod: refreshedSelectedCandidate.printingMethod,
          targetMargins: candidateTargetMargins,
        });
        setCalculationError(null);
        setRecommendationModalOpen(true);
        console.log("[refreshCandidates] auto reapplied", {
          candidate: refreshedSelectedCandidate.id,
          state: selectedResult.selectedCandidateId,
        });
        setShortagePlansOpen(false);
        setServerResult({
          result: selectedResult,
          originalResult: refreshedOriginalResult,
          candidates: refreshedCandidates,
          inputJson: JSON.stringify(serverResult.originalCalculationRequest ?? basisRequest),
          requestNonQuantityJson: selectionNonQuantityJson,
          selectedCandidateId: refreshedSelectedCandidate.id,
          originalQuantity: serverResult.originalQuantity ?? refreshedOriginalResult.quantity,
          originalSkuQuantities: serverResult.originalSkuQuantities ?? refreshedOriginalResult.film.skuCosts.map((sku) => sku.quantity),
          originalInputJson: serverResult.originalInputJson ?? serverResult.inputJson,
          originalRequestNonQuantityJson: serverResult.originalRequestNonQuantityJson ?? serverResult.requestNonQuantityJson,
          originalPrintingMethod,
          calculationRequest: selectionRequest,
          originalCalculationRequest: serverResult.originalCalculationRequest ?? serverResult.calculationRequest ?? basisRequest,
          pricingSnapshot: selectionPricingSnapshot ?? serverResult.pricingSnapshot,
        });
        applyCandidateQuantities(refreshedSelectedCandidate.adjustedQuantity, refreshedSelectedCandidate.adjustedSkuQuantities);
        writeChecklistSnapshot(selectedResult, refreshedSelectedCandidate.adjustedSkuQuantities.map((quantity, index) => ({
          name: form.skus[index]?.bulkName || form.skus[index]?.name || `充填物${index + 1}`,
          quantity,
          fillMl: form.skus[index]?.fillMl ?? "0",
          colorCount: form.skus[index]?.colorCount ?? "0",
        })));
        setCalculatedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
        return;
      }

      const basisInputJson = JSON.stringify(request);
      const { spec: basisSpec, quantity: _basisQuantity, ...basisNonQuantityRest } = request;
      const { skuQuantities: _basisSkuQuantities, ...basisNonQuantitySpec } = basisSpec;
      const basisNonQuantityJson = JSON.stringify({
        spec: basisNonQuantitySpec,
        ...basisNonQuantityRest,
      });
      setRecommendationModalOpen(candidates.length > 0);
      setServerResult({
        result: originalResult,
        originalResult,
        candidates,
        inputJson: serverResult.inputJson,
        requestNonQuantityJson: serverResult.requestNonQuantityJson,
        selectedCandidateId: "",
        originalQuantity: serverResult.originalQuantity ?? originalResult.quantity,
        originalSkuQuantities: serverResult.originalSkuQuantities ?? originalResult.film.skuCosts.map((sku) => sku.quantity),
        originalInputJson: serverResult.originalInputJson ?? basisInputJson,
        originalRequestNonQuantityJson: serverResult.originalRequestNonQuantityJson ?? basisNonQuantityJson,
        originalPrintingMethod: serverResult.originalPrintingMethod ?? INPUT_PRINTING_METHOD,
        calculationRequest: request,
        originalCalculationRequest: basisRequest,
        pricingSnapshot: pricingSnapshot ?? serverResult.pricingSnapshot,
      });
    } catch (error) {
      if (!refreshError && error instanceof Error) refreshError = error.message;
      if (isCurrentCalculation(requestOrder)) {
        const mappedError = calculationErrorFor(error, "candidate_refresh_failed");
        setSelectionError({
          code: mappedError.code,
          message: refreshError
            ? `最新の候補を取得できませんでした。（エラー: ${refreshError}）`
            : "最新の候補を取得できませんでした。ネットワークを確認し、もう一度お試しください。",
        });
        window.dispatchDebugError?.(mappedError.code);
      }
    } finally {
      if (requestOrder === requestOrderRef.current) {
        setPending(false);
        setSelecting(false);
      }
    }
  };

  const selectRedactedCandidate = async (candidate: ReturnedPublicProjection["candidates"][number]) => {
    if (!redactedCalculation || selecting) return;
    // Redacted plans stay on their calculation review page until the user
    // presses 見積書へ進む. Never auto-navigate from a candidate click.
    const requestOrder = ++requestOrderRef.current;
    setSelecting(true);
    setSelectionError(null);
    setRedactedCompareOpen(false);
    try {
      // Candidate IDs are minted from the customer's input basis. After the
      // first redacted candidate is selected, its adjusted quantity/SKU plan
      // must not become the search basis for a different candidate.
      const base = redactedCalculation.originalRequest;
      const adjusted = candidate.adjustedSkuQuantities;
      const quantity = adjusted.reduce<Decimal>((total, value) => total.plus(D(value)), D(0)).toString();
      const candidatePrintingMethod: PrintingMethod = candidate.printingMethod === "gravure" ? "gravure" : "digital";
      const basisTargetMargins = targetMarginsForPrintingMethod(
        INPUT_PRINTING_METHOD,
        marginRate(marginSelections[INPUT_PRINTING_METHOD]),
      );
      const candidateTargetMargins = targetMarginsForPrintingMethod(
        candidatePrintingMethod,
        marginRate(marginSelections[candidatePrintingMethod]),
      );
      const request: CalculationInput = {
        ...base,
        printingMethod: INPUT_PRINTING_METHOD,
        targetMargins: basisTargetMargins,
        recommendationMode: true,
        selectedCandidateId: candidate.id,
        selectedCandidateTargetMargins: candidateTargetMargins,
      };
      const { response, payload } = await postCalculationWithTimeout(request);
      if (!isCurrentCalculation(requestOrder)) return;
      if (!response.ok) throw new Error(payload.error ?? "candidate_calculation_failed");
      const projection = returnedProjectionFrom(payload);
      if (!projection) throw new Error("candidate_response_invalid");
      setRedactedCalculation({
        projection,
        originalRequest: base,
        request,
        selectedCandidateId: candidate.id,
      });
      applyCandidateQuantities(quantity, adjusted);
      setCalculatedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    } catch (error) {
      if (isCurrentCalculation(requestOrder)) {
        const mapped = calculationErrorFor(error, "candidate_calculation_failed");
        setSelectionError(mapped);
      }
    } finally {
      if (requestOrder === requestOrderRef.current) setSelecting(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocker || selecting) return;
    if (repriceSelectedCandidate && selectedRecommendation) {
      await selectCandidate(selectedRecommendation, true);
      return;
    }
    const requestOrder = ++requestOrderRef.current;
    setPending(true);
    setCalculationError(null);
    if (!selectedRecommendation) setServerResult(null);
    setRedactedCalculation(null);
    try {
      // Candidate IDs are based on the original quantities. Keep that basis
      // while refreshing a film plan if the user has left its quantities alone.
      const previousCandidate = selectedQuantitiesMatchForm ? selectedRecommendation : null;
      const originalRequest = serverResult?.originalCalculationRequest;
      const replayBasis = previousCandidate && originalRequest ? {
        ...basisCalculationInput,
        quantity: originalRequest.quantity,
        spec: { ...basisCalculationInput.spec, skuQuantities: originalRequest.spec.skuQuantities },
      } : basisCalculationInput;
      let refreshed = await calculateRecommendations(replayBasis);
      if (!isCurrentCalculation(requestOrder)) return;
      if (refreshed.calculation && previousCandidate) {
        const sameCandidate = refreshed.calculation.candidates.find((candidate) => candidate.id === previousCandidate.id
          && candidate.route === previousCandidate.route);
        if (sameCandidate) {
          await selectCandidate(sameCandidate, false, refreshed.calculation);
          return;
        }
        if (JSON.stringify(replayBasis) !== basisInputJson) {
          refreshed = await calculateRecommendations(basisCalculationInput);
          if (!isCurrentCalculation(requestOrder)) return;
        }
      }
      setServerResult(refreshed.calculation);
      setRedactedCalculation(refreshed.redacted);
      setRecommendationModalOpen(Boolean(refreshed.calculation));
      if (refreshed.calculation?.result.printingMethod === activePrintingMethod) {
        writeChecklistSnapshot(refreshed.calculation.result);
      }
      setCalculatedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    } catch (error) {
      if (isCurrentCalculation(requestOrder)) {
        const displayError = calculationErrorFor(error, "calculation_failed");
        setCalculationError(displayError);
        window.dispatchDebugError?.(displayError.code);
      }
    } finally {
      if (requestOrder === requestOrderRef.current) setPending(false);
    }
  };

  // 조건変更後は自動試算を見せず、必ずサーバー再計算結果へ切り替える。
  const resultShown = !staleResult && serverResult?.result.printingMethod === activePrintingMethod
    ? serverResult.result
    : null;
  const needsCandidateSelection = !staleResult && serverResult !== null && !resultShown;
  const initialUnitCostPerPiece = resultShown
    ? D(resultShown.costPerPieceComponents.fixedLot)
      .plus(resultShown.costPerPieceComponents.custom)
      .plus(resultShown.costPerPieceComponents.copperPlate)
      .plus(resultShown.costPerPieceComponents.setup)
      .toString()
    : "0";
  const pouchUnitCostPerPiece = resultShown
    ? D(resultShown.costPerPieceComponents.film)
      .plus(resultShown.costPerPieceComponents.bulk)
      .plus(resultShown.costPerPieceComponents.variableProcessing)
      .toString()
    : "0";
  const resultPrintingMethod = activePrintingMethod;
  const calculateLabel = pending ? "計算中..."
    : repriceSelectedCandidate ? "選択したプランを再計算"
    : staleResult ? "再計算して候補を見る"
    : serverResult ? "候補を再取得"
    : "フィルム候補を探す";
  const quotationPreview = useMemo(
    () => resultShown && marginValid ? calculateAutomaticQuotation(resultShown, effectiveMargin) : null,
    [effectiveMargin, marginValid, resultShown],
  );
  const actualMarginPercent = quotationPreview?.subtotal.gt(0) && resultShown
    ? quotationPreview.subtotal.minus(resultShown.costTotal).div(quotationPreview.subtotal).times(100).toDecimalPlaces(2)
    : null;
  const quotationPreviewsByMargin = useMemo(() => {
    const previews = new Map<string, NonNullable<ReturnType<typeof calculateAutomaticQuotation>>>();
    if (!resultShown) return previews;
    for (const sellingPrice of resultShown.sellingPrices) {
      const preview = calculateAutomaticQuotation(resultShown, sellingPrice.margin);
      if (preview) previews.set(sellingPrice.margin, preview);
    }
    return previews;
  }, [resultShown]);
  // 選択したD/K/Y候補をそのまま見積ドラフトへ引き継ぐ。未選択時は入力値基準。
  const quotationDraftResult = resultShown;
  const selectedShortageReference = Boolean(selectedRecommendation && !selectedRecommendation.isFulfilling);
  const fulfillingRecommendationCandidates = serverResult?.candidates.filter((candidate) => candidate.isFulfilling) ?? [];
  const shortageRecommendationCandidates = serverResult?.candidates.filter((candidate) => (
    !candidate.isFulfilling && !isNearTargetShortage(candidate)
  )) ?? [];
  const nearTargetShortageCandidates = serverResult?.candidates.filter((candidate) => (
    isNearTargetShortage(candidate)
  )) ?? [];
  const shortagePlansVisible = shortagePlansOpen || selectedShortageReference;
  const isInputBasisSelection = activePrintingMethod === INPUT_PRINTING_METHOD
    && (!serverResult?.selectedCandidateId || serverResult.selectedCandidateId === INPUT_BASIS_SELECTION_ID);
  const originalResult = serverResult?.originalResult;
  const inputBasisEquivalentCandidate = originalResult
    ? serverResult?.candidates.find((candidate) => sameFilmPlanAsInput(candidate, originalResult)) ?? null
    : null;
  const visibleFulfillingRecommendationCandidates = fulfillingRecommendationCandidates.filter((candidate) => (
    candidate.id !== inputBasisEquivalentCandidate?.id
  ));
  const originalFilm = originalResult?.film;
  const originalWebWidthMm = originalResult?.gravure?.materialWidthMm
    ? Number(originalResult.gravure.materialWidthMm)
    : originalFilm?.skuCosts[0]?.webWidthMm ?? effectiveSize.webWidthMm;
  const originalMultiplier = originalFilm?.skuCosts[0]?.multiplier ?? 1;
  const originalColorCounts = form.skus.map((sku) => Math.max(0, Number(sku.colorCount) || 0));
  const originalColorTotal = originalColorCounts.reduce((total, value) => total + value, 0);
  const originalColorText = originalColorCounts.length > 1
    ? `${originalColorCounts.join("+")}（計${originalColorTotal}色）`
    : `${originalColorTotal}色`;
  const originalRouteText = originalResult?.printingMethod === "gravure"
    ? "グラビア / 韓国輸入"
    : "デジタル";
  const originalFilmComposition = "PET12+AL7+PET12+LLDPE50";
  const originalRequiredLengthM = D(originalResult?.film.requiredLengthM ?? "0");
  const originalOrderLengthM = D(originalResult?.film.orderLengthM ?? "0");
  const originalSurplusLengthM = Decimal.max(originalOrderLengthM.minus(originalRequiredLengthM), D(0));
  const originalSurplusPieces = originalResult
    ? Decimal.max(D(originalResult.film.actualQuantity).minus(D(originalResult.quantity)), D(0))
    : D(0);
  const originalOrderAdjustment = originalResult?.film.orderAdjustment ?? "none";
  const originalOrderReason = originalOrderAdjustment === "minimum_total_allocation"
    ? "フィルム合計最低500mのため、最低発注量まで引き上げました。"
    : originalOrderAdjustment === "minimum_sku_allocation"
      ? "SKU最低300mのため、各SKUの発注長を引き上げました。"
      : "必要長を100m単位に切り上げて発注します。";

  useEffect(() => {
    if (!serverResult || !quotationDraftResult) return;
    // L-1: グラビアは目標利益率ごとのサーバー計算（スナップショット）がないと発行できない。
    // 再計算前の利益率で見積ドラフトを作らず、見積画面に再計算の案内を出す。
    if (
      quotationDraftResult.printingMethod === "gravure"
      && !quotationDraftResult.sellingPrices.some(({ margin }) => marginValid && D(margin).eq(D(effectiveMargin)))
    ) {
      sessionStorage.removeItem(QUOTATION_DRAFT_KEY);
      sessionStorage.setItem(SIMULATOR_STALE_STATUS_KEY, "margin-not-recalculated");
      return;
    }
    const draftSkus = form.skus.map((sku, index) => {
      const quantity = D(selectedRecommendation?.adjustedSkuQuantities[index] ?? sku.quantity);
      const requiredLengthM = calculateRequiredProductionLength(effectiveSize, quantity, parameters.lossRate, Number(form.connected));
      const orderLengthM = selectedRecommendation
        && (selectedRecommendation.route === "D" || selectedRecommendation.route === "K" || selectedRecommendation.route === "Y")
        ? D(candidateSkuOrderLengthM(
          selectedRecommendation,
          index,
          quotationDraftResult.film.skuCosts[index]?.orderLengthM ?? quotationDraftResult.film.orderLengthM,
        ))
        : quotationDraftResult.film.skuCosts[index]?.orderLengthM ?? quotationDraftResult.film.orderLengthM;
      return {
        name: sku.bulkName || sku.name,
        quantity: quantity.toString(),
        fillMl: sku.fillMl,
        colorCount: sku.colorCount,
        requiredLengthM: requiredLengthM.toString(),
        orderLengthM: orderLengthM.toString(),
      };
    });
    try {
      sessionStorage.setItem(
        QUOTATION_DRAFT_KEY,
        JSON.stringify(buildQuotationDraft(quotationDraftResult, {
          quotationNumber: "",
          sourceHash: quotationDraftResult.audit.resultJsonSha256,
          resultHash: quotationDraftResult.audit.resultJsonSha256,
          widthMm: form.widthMm,
          lengthMm: form.lengthMm,
          connected: form.connected,
          skuNames: form.skus.map((sku, index) => (sku.bulkName || sku.name).trim() || `充填物${index + 1}`),
          targetMargin: effectiveMargin,
          printingMethod: quotationDraftResult.printingMethod,
          filmComposition: "PET12+AL7+PET12+LLDPE50",
          parameters: effectiveParameters,
          lossRate: parameters.lossRate,
          bulkUnitPrice: form.bulkPrice,
          setupCost: form.setupCost,
          setupQuantity: form.setupQuantity,
          webWidthMm: activeMaterialWidthMm(quotationDraftResult, effectiveSize.webWidthMm) ?? effectiveSize.webWidthMm,
          lanes: effectiveSize.lanes,
          pitchMm: D(effectiveSize.lengthMm).plus(effectiveSize.pitchAddMm).toString(),
          pitchAddMm: effectiveSize.pitchAddMm,
          prodMultiplier: effectiveSize.prodMultiplier,
          colorCount: quotationDraftResult.gravure?.copperPlateCount
            ?? Math.max(...form.skus.map((sku) => Number(sku.colorCount) || 0)),
          skus: draftSkus,
          gravureParameters: normalizedGravureParameters,
          calculationRequest: serverResult.calculationRequest,
          originalQuantity: serverResult.originalResult.quantity,
          selectedCandidateShortage: selectedShortageReference,
          pricingSnapshot: selectedRecommendation?.printingMethod === "gravure"
            ? serverResult.pricingSnapshot
            : undefined,
        })),
      );
      sessionStorage.removeItem(SIMULATOR_STALE_STATUS_KEY);
    } catch {
      // モード制限時は手入力用の既定見積書へフォールバックする。
    }
  }, [effectiveMargin, effectiveSize, form.connected, form.lengthMm, form.printingMethod, form.skus, form.widthMm, normalizedGravureParameters, parameters.lossRate, quotationDraftResult, selectedRecommendation]); // eslint-disable-line react-hooks/exhaustive-deps -- effectiveSizeはform寸法から派生するため二重依存を避ける。

  useEffect(() => {
    if (!serverResult || (!staleResult && !needsCandidateSelection)) return;
    sessionStorage.removeItem(QUOTATION_DRAFT_KEY);
    // 利益率だけ未再計算の場合は、より具体的な案内（margin-not-recalculated）を残す。
    if (sessionStorage.getItem(SIMULATOR_STALE_STATUS_KEY) !== "margin-not-recalculated") {
      sessionStorage.setItem(SIMULATOR_STALE_STATUS_KEY, "input-changed");
    }
  }, [needsCandidateSelection, serverResult, staleResult]);


  useEffect(() => {
    if (!simulatorStateLoaded) return;
    const simulatorStateJson = JSON.stringify({
      version: 1,
      form,
      marginSelections,
      parameters,
      gravureParameters: normalizedGravureParameters,
      machineBreakdown,
      productionSpeedManual,
      filmUnitPricesTouched,
      serverResult,
      calculatedAt,
    });
    try {
      sessionStorage.setItem(SIMULATOR_STATE_KEY, simulatorStateJson);
    } catch {
      // private mode 등 저장 실패 시에도 계산은 계속 동작한다.
    }
    try {
      localStorage.setItem("pouch-simulator-state-persistent-v1", simulatorStateJson);
    } catch {
      // private mode 등 저장 실패 시에도 계산은 계속 동작한다.
    }
  }, [calculatedAt, filmUnitPricesTouched, form, machineBreakdown, marginSelections, normalizedGravureParameters, parameters, productionSpeedManual, serverResult, simulatorStateLoaded]);

  useEffect(() => {
    // Print the same simulator layout on every machine. Print media itself is
    // only 210mm wide, so normalize desktop/mobile to canonical CSS widths and
    // scale the complete UI to A4 paper.
    let sectionsToRestoreAfterPrint: HTMLDetailsElement[] = [];
    const prepareUiPrint = () => {
      // Chromium's Page.pdf API can emit beforeprint again after the manual
      // event used by tests. Keep the first captured collapse state in that case.
      if (document.body.dataset.simulatorPrint === "ui") return;
      // Use canonical print widths instead of each developer's browser window
      // size. Every desktop therefore prints the same three-column layout and
      // every mobile prints the same one-column layout.
      const isMobile = window.matchMedia("(max-width: 1100px)").matches;
      const viewportWidth = isMobile ? 390 : 1440;
      const a4WidthPx = 793.700787;
      document.body.dataset.simulatorPrint = "ui";
      document.body.dataset.simulatorPrintViewport = viewportWidth > 1100 ? "desktop" : "mobile";
      document.body.dataset.simulatorPrintWidth = String(viewportWidth);
      document.body.style.width = `${viewportWidth}px`;
      document.body.style.zoom = String(a4WidthPx / viewportWidth);
      // Collapsed cards omit their calculation basis from the printed UI.
      // Expand every simulator card for print, then restore the user's on-screen
      // collapse state after the browser finishes generating the PDF.
      const sections = Array.from(document.querySelectorAll<HTMLDetailsElement>(".app-shell details"));
      sectionsToRestoreAfterPrint = sections.filter((section) => !section.open);
      for (const section of sections) section.open = true;
    };
    const resetUiPrint = () => {
      delete document.body.dataset.simulatorPrint;
      delete document.body.dataset.simulatorPrintViewport;
      delete document.body.dataset.simulatorPrintWidth;
      document.body.style.width = "";
      document.body.style.zoom = "";
      for (const section of sectionsToRestoreAfterPrint) {
        if (section.isConnected) section.open = false;
      }
      sectionsToRestoreAfterPrint = [];
    };
    window.addEventListener("beforeprint", prepareUiPrint);
    window.addEventListener("afterprint", resetUiPrint);
    return () => {
      window.removeEventListener("beforeprint", prepareUiPrint);
      window.removeEventListener("afterprint", resetUiPrint);
      resetUiPrint();
    };
  }, []);

  const redactedSelected = redactedCalculation?.projection.candidates.find(
    (candidate) => candidate.id === redactedCalculation.selectedCandidateId,
  ) ?? null;
  const continueRedactedQuote = () => {
    if (!redactedCalculation || !redactedSelected) return;
    try {
      sessionStorage.setItem(
        QUOTATION_DRAFT_KEY,
        JSON.stringify(buildRedactedQuotationDraft(redactedCalculation.projection, {
          productSummary: form.skus.map((sku) => (sku.bulkName || sku.name).trim() || "充填物").join(" / "),
          sizeSummary: `${form.widthMm}×${form.lengthMm}mm / ${form.connected}連`,
          targetMargin: effectiveMargin,
        })),
      );
      sessionStorage.removeItem(SIMULATOR_STALE_STATUS_KEY);
      // Session-scoped quotation handoff intentionally reloads the app.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/quote");
    } catch {
      setCalculationError({ code: "quotation_draft_failed", message: "見積書ドラフトを作成できませんでした。" });
    }
  };

  if (redactedCalculation) {
    const projection = redactedCalculation.projection;
    const compareCandidates = redactedCompareOpen || !redactedSelected;
    return (
      <main className="simulator-page">
        <div className="app-shell">
          <header className="app-header">
            <div>
              <h1>パウチ参考原価・販売価格シミュレーター</h1>
              <p>サーバー発行の非開示プロジェクションで計算を継続できます。</p>
            </div>
          </header>
          <section className="panel" data-testid="server-result" data-state="redacted_calculated">
            <div className="result-header">
              <h2>原価・調達プラン</h2>
              <span className="result-status">計算済み {calculatedAt ?? ""}</span>
            </div>
            <p className="help" data-testid="redacted-snapshot">
              スナップショット {projection.pricingSnapshot.id.slice(0, 8)}… ／ asOf {projection.pricingSnapshot.asOf}
            </p>
            {calculationError ? <p className="error" role="alert" data-testid="calculation-error">{calculationError.message}</p> : null}
            {selectionError ? <p className="error" role="alert" data-testid="candidate-selection-error">{selectionError.message}</p> : null}
            {redactedSelected ? (
              <article className="recommendation-card selected" data-testid="redacted-selected-summary">
                <h3>{redactedSelected.detailLabel ?? `${redactedSelected.route} route`}</h3>
                <p>{redactedSelected.materialText ?? ""} {redactedSelected.colorText ?? ""}</p>
                <dl>
                  <div><dt>数量</dt><dd>{formatNumber(redactedSelected.adjustedQuantity, 0)}枚</dd></div>
                  <div><dt>発注長</dt><dd>{formatNumber(redactedSelected.orderLengthM, 0)}m</dd></div>
                  <div><dt>フィルム総額</dt><dd>{formatCurrency(redactedSelected.filmTotalYen, 0)}</dd></div>
                  <div><dt>フィルム単価</dt><dd>{formatCurrency(redactedSelected.filmCostPerPieceYen, 2)}</dd></div>
                  {redactedSelected.allInCostPerPieceYen ? <div><dt>総原価単価</dt><dd>{formatCurrency(redactedSelected.allInCostPerPieceYen, 2)}</dd></div> : null}
                </dl>
                <strong>選択中</strong>
              </article>
            ) : null}
            {compareCandidates ? (
              <div className="recommendation-list">
                {projection.candidates.map((candidate) => (
                  <article key={candidate.id} data-testid={`redacted-candidate-${candidate.id}`} className={candidate.id === projection.selectedCandidateId ? "recommendation-card selected" : "recommendation-card"}>
                    <h3>{candidate.detailLabel ?? `${candidate.route} route`}</h3>
                    <p>{candidate.materialText ?? ""} {candidate.colorText ?? ""}</p>
                    <dl>
                      <div><dt>数量</dt><dd>{formatNumber(candidate.adjustedQuantity, 0)}枚</dd></div>
                      <div><dt>発注長</dt><dd>{formatNumber(candidate.orderLengthM, 0)}m</dd></div>
                      <div><dt>フィルム総額</dt><dd>{formatCurrency(candidate.filmTotalYen, 0)}</dd></div>
                      <div><dt>フィルム単価</dt><dd>{formatCurrency(candidate.filmCostPerPieceYen, 2)}</dd></div>
                      {candidate.allInCostPerPieceYen ? <div><dt>総原価単価</dt><dd>{formatCurrency(candidate.allInCostPerPieceYen, 2)}</dd></div> : null}
                    </dl>
                    {candidate.id !== projection.selectedCandidateId ? (
                      <button type="button" disabled={selecting || pending} onClick={() => void selectRedactedCandidate(candidate)}>このプランを選択</button>
                    ) : <strong>選択中</strong>}
                  </article>
                ))}
              </div>
            ) : null}
            <div className="result-actions">
              {redactedSelected ? (
                <button
                  className="button secondary"
                  type="button"
                  data-testid="redacted-compare-toggle"
                  disabled={selecting || pending}
                  onClick={() => setRedactedCompareOpen((open) => !open)}
                >
                  {redactedCompareOpen ? "候補を閉じる" : "候補を比較"}
                </button>
              ) : null}
              <form onSubmit={submit}><button className="btn-primary" type="submit" data-testid="recalculate-redacted" disabled={pending}>{pending ? "計算中..." : "再計算"}</button></form>
              <button className="btn-primary" type="button" data-testid="continue-redacted-quote" disabled={!redactedSelected || pending || selecting} onClick={continueRedactedQuote}>見積書へ進む</button>
            </div>
          </section>
        </div>
      </main>
    );
  }

  const effectiveProductionSpeedPerMinute = Number(form.connected) > 0
    ? Number(effectiveParameters.productionSpeedPerMinute) * Number(CONNECTED_PRODUCTION_SPEED_FACTOR[Number(form.connected) as 1 | 2 | 3 | 4] ?? 1)
    : Number(effectiveParameters.productionSpeedPerMinute);
  const effectiveProductionSpeed = effectiveProductionSpeedPerMinute * 60;
  const totalChambers = isNumericInput(form.quantity) && Number(form.quantity) > 0
    ? Number(form.quantity) * Number(form.connected)
    : null;
  const bulkUsagePreview = (() => {
    if (!(isNumericInput(form.quantity) && Number(form.quantity) > 0) || !Number.isInteger(Number(form.connected)) || Number(form.connected) <= 0) return null;
    if (chamberConfigActive && chamberFillsValid) {
      // 액체별: 본체(매수×그 액체 실 합계×1.1) + 초기투입 1회 + 테스트(500×열수×최대실충전량).
      const quantity = Number(form.quantity);
      const loss = Number(parameters.bulkLossRate) || 0;
      const initial = Number(form.method === "hopper" ? parameters.hopperInitialChargeMl : parameters.pressureInitialChargeMl) || 0;
      const groups = new Map<string, number[]>();
      for (const chamber of form.chambers) {
        const key = `${chamber.name}	${chamber.price}`;
        const fills = groups.get(key);
        if (fills) fills.push(Number(chamber.fill));
        else groups.set(key, [Number(chamber.fill)]);
      }
      let usage = 0;
      for (const fills of groups.values()) {
        const sumF = fills.reduce((total, fill) => total + fill, 0);
        const maxF = Math.max(...fills);
        usage += quantity * sumF * (1 + loss) + initial + Number(parameters.fillTestRuns) * Number(form.lanes) * maxF;
      }
      return usage;
    }
    let filledVolume = 0;
    let totalQuantity = 0;
    for (const sku of form.skus) {
      const q = Number(sku.quantity);
      const f = Number(sku.fillMl);
      if (!Number.isFinite(q) || !Number.isFinite(f)) return null;
      filledVolume += q * Number(form.connected) * f;
      totalQuantity += q;
    }
    if (totalQuantity <= 0) return null;
    const avgFill = filledVolume / totalQuantity / Number(form.connected);
    const initial = Number(form.method === "hopper" ? parameters.hopperInitialChargeMl : parameters.pressureInitialChargeMl) || 0;
    const test = Number(parameters.fillTestRuns) * Number(form.lanes) * avgFill;
    return filledVolume * (1 + (Number(parameters.bulkLossRate) || 0)) + initial + test;
  })();

  return (
    <main className="simulator-page">
      <div className="app-shell">
        <header className="app-header">
          <div><h1>パウチ参考原価・販売価格シミュレーター</h1><p>販売数量は連結後パウチ「枚」、充填は区画「室」で計算します。</p></div>
        </header>
        <details className="quick-guide" data-testid="simulator-guide">
          <summary>はじめての方へ：5ステップで進める</summary>
          <ol>
            <li data-testid="simulator-guide-step-1">パウチの形・サイズ・発注数量を選びます。</li>
            <li data-testid="simulator-guide-step-2">充填方法・SKU・色数など、内容物の条件を設定します。</li>
            <li data-testid="simulator-guide-step-3">「サーバーで再計算する」で、入力した条件のデジタル印刷試算を確認します。</li>
            <li data-testid="simulator-guide-step-4">D／K／Yの調達計画を、合算原価・製造数・注意点で比べます。</li>
            <li data-testid="simulator-guide-step-5">使う計画を選び、見積書発行へ進みます。</li>
          </ol>
        </details>
        <form onSubmit={submit} className="layout" noValidate data-testid="quotation-form" data-state={staleResult ? "stale" : "current"}>
          <section className="panel" aria-labelledby="input-title">
            <h2 id="input-title">製品情報</h2>
            <Field label="サイズ" htmlFor="size"><select id="size" value={form.sizeKey} onChange={(e) => { const key = e.target.value as SizeKey; const s = sizeMaster[key]; set("sizeKey", key); patchForm({ widthMm: s.widthMm, lengthMm: s.lengthMm, connected: connectedChambersForSizeKey(key) }); }}>{Object.values(sizeMaster).filter((size) => size.key !== "round-60x80-2" && size.key !== "round-70x120-3").map((size) => <option key={size.key} value={size.key}>{size.label}</option>)}</select></Field>
            <div className="field"><label htmlFor="custom"><input id="custom" type="checkbox" checked={form.custom} onChange={(e) => { const checked = e.target.checked; if (checked) patchForm({ custom: true }); else patchForm({ custom: false, widthMm: standardSize.widthMm, lengthMm: standardSize.lengthMm }); }} /> カスタム区分</label><p className="help">チェックすると左右幅・長さを自由入力できます。列数は選択サイズを引き継ぎ、原反幅・価格帯・配送単位は幅から自動判定します（参考計算）。</p></div>
            <div className="field-row">
              <Field label="左右幅 (mm)" htmlFor="width"><input id="width" inputMode="decimal" readOnly={!form.custom} aria-readonly={!form.custom} aria-describedby={dimensionMismatch ? "dimension-error" : undefined} value={form.widthMm} onChange={(e) => set("widthMm", e.target.value)} /></Field>
              <Field label="長さ (mm)" htmlFor="length"><input id="length" inputMode="decimal" readOnly={!form.custom} aria-readonly={!form.custom} value={form.lengthMm} onChange={(e) => set("lengthMm", e.target.value)} /></Field>
            </div>
            {dimensionMismatch ? <p className="error" id="dimension-error" role="alert">標準サイズの寸法と一致しません。カスタム区分を使用してください。</p> : null}
            {form.custom && customDimensionsValid ? (
              <p className="help" data-testid="custom-size-info">原反幅（自動）＝{effectiveSize.webWidthMm}mm ／ 価格帯＝{effectiveSize.priceBand === "lte570" ? "570mm以下" : "571〜740mm"} ／ 配送単位＝{shippingUnitForWidth(effectiveSize.webWidthMm, parameters)}m/回</p>
            ) : null}
            <div className="field-row">
              <Field label="発注数量 (枚)" htmlFor="quantity"><input id="quantity" inputMode="numeric" value={form.quantity} onChange={(e) => patchForm({ quantity: e.target.value, skus: redistributeSkus(form.skus, e.target.value) })} /></Field>
              <div className="field">
                <span>充填量（数量加重平均）</span>
                <p className="effective-speed" data-testid="avg-fill">{formatNumber(weightedAvgFill)} g/室（比重1で換算）</p>
                <p className="help">充填量はSKUごとに設定します。ここでは平均値を表示します。</p>
              </div>
            </div>
            <div className="field" data-testid="sku-block">
              <label htmlFor="sku-count">SKU数（並列生産数）</label>
              <input id="sku-count" data-testid="sku-count" inputMode="numeric" min="1" step="1" value={form.skuCount} onChange={(e) => { const count = Math.max(0, Math.floor(Number(e.target.value) || 0)); setForm((old) => ({ ...old, skuCount: e.target.value, skus: resizeSkus(old, count) })); }} />
              <div className="sku-cards">
                {form.skus.map((sku, index) => (
                  <fieldset className="sku-card" key={index} data-testid={`sku-card-${index}`}>
                    <legend>SKU-{index + 1}</legend>
                    <div className="sku-card-grid">
                      <Field label="バルク名 ★" htmlFor={`sku-bulk-name-${index}`}>
                        <input
                          id={`sku-bulk-name-${index}`}
                          data-testid={`sku-bulk-name-${index}`}
                          value={sku.bulkName}
                          placeholder={index === 0 ? (form.skus[0]?.name.trim() || "充填物1") : (form.skus[0]?.bulkName || form.skus[0]?.name.trim() || "充填物1")}
                          onChange={(event) => setForm((old) => ({ ...old, skus: old.skus.map((value, i) => (i === index ? { ...value, bulkName: event.target.value } : value)) }))}
                        />
                      </Field>
                      <Field label="バルク単価 (円/g)" htmlFor={`sku-bulk-price-${index}`}>
                        <input
                          id={`sku-bulk-price-${index}`}
                          data-testid={`sku-bulk-price-${index}`}
                          inputMode="decimal"
                          disabled={chamberConfigActive}
                          value={sku.bulkUnitPrice}
                          onChange={(event) => setForm((old) => ({ ...old, skus: old.skus.map((value, i) => (i === index ? { ...value, bulkUnitPrice: event.target.value } : value)) }))}
                        />
                      </Field>
                    </div>
                    {chamberConfigActive ? (
                      <div className="sku-card-grid">
                        {form.chambers.map((chamber, roomIndex) => (
                          <Field key={`${index}-${roomIndex}`} label={`${roomIndex + 1}室 バルク名`} htmlFor={`sku-chamber-name-${index}-${roomIndex}`}>
                            <input
                              id={`sku-chamber-name-${index}-${roomIndex}`}
                              data-testid={`sku-chamber-name-${index}-${roomIndex}`}
                              value={sku.chamberNames[roomIndex] ?? chamber.name}
                              onChange={(event) => setForm((old) => ({
                                ...old,
                                skus: old.skus.map((value, i) => (i === index ? {
                                  ...value,
                                  chamberNames: value.chamberNames.map((name, room) => (room === roomIndex ? event.target.value : name)),
                                } : value)),
                              }))}
                            />
                          </Field>
                        ))}
                      </div>
                    ) : null}
                    <div className="sku-card-grid">
                      <Field label="発注枚数" htmlFor={`sku-quantity-${index}`}>
                        <input
                          id={`sku-quantity-${index}`}
                          data-testid={`sku-quantity-${index}`}
                          inputMode="numeric"
                          aria-invalid={!(isPositiveDecimalInput(sku.quantity) && Number.isInteger(Number(sku.quantity)))}
                          value={sku.quantity}
                          onChange={(event) => setForm((old) => ({ ...old, skus: old.skus.map((value, i) => (i === index ? { ...value, quantity: event.target.value } : value)) }))}
                        />
                      </Field>
                      <Field label="充填量 (g/室・比重1)" htmlFor={`sku-fill-${index}`}>
                        <input
                          id={`sku-fill-${index}`}
                          data-testid={`sku-fill-${index}`}
                          inputMode="decimal"
                          disabled={chamberConfigActive}
                          aria-invalid={!isPositiveDecimalInput(sku.fillMl)}
                          value={sku.fillMl}
                          onChange={(event) => setForm((old) => ({ ...old, skus: old.skus.map((value, i) => (i === index ? { ...value, fillMl: event.target.value } : value)) }))}
                        />
                        {chamberConfigActive ? <p className="help">室ごとの液体設定を使用中のため、充填量は各室の行で入力します。</p> : null}
                      </Field>
                      <Field label="印刷色数" htmlFor={`sku-color-${index}`}>
                        <input
                          id={`sku-color-${index}`}
                          data-testid={`sku-color-${index}`}
                          inputMode="numeric"
                          aria-invalid={!isNonNegativeDecimalInput(sku.colorCount)}
                          value={sku.colorCount}
                          onChange={(event) => setForm((old) => ({ ...old, skus: old.skus.map((value, i) => (i === index ? { ...value, colorCount: event.target.value } : value)) }))}
                        />
                      </Field>
                    </div>
                  </fieldset>
                ))}
              </div>
              <p className="help">SKUごとにバルク名・発注枚数・充填量・色数を設定できます。発注枚数の合計が発注数量（{formatNumber(form.quantity)}枚）と一致する必要があります。充填量のgは比重1で換算します。</p>
              {!skuQuantitiesValid ? <p className="error" role="alert" data-testid="sku-sum-error">SKU合計 {formatNumber(skuQuantitySum)} 枚 ≠ 発注数量 {formatNumber(form.quantity)} 枚。各SKUの発注枚数を調整してください。</p> : null}
            </div>
            <fieldset className="field" id="connected"><legend>連結形式</legend><div className="radio-cards">{(["1", "2", "3", "4"] as const).map((value) => <label key={value}><input type="radio" name="connected" value={value} checked={form.connected === value} onChange={() => setForm((old) => {
              const count = Number(value) || 1;
              const chambers = Array.from({ length: count }, (_, index) => old.chambers[index] ?? {
                name: old.chambers[0]?.name ?? "",
                fill: old.chambers[0]?.fill ?? old.skus[0]?.fillMl ?? "3",
                price: old.chambers[0]?.price ?? old.bulkPrice,
              });
              return { ...old, connected: value, chambers, skus: old.skus.map((sku) => ({
                ...sku,
                chamberNames: Array.from({ length: count }, (_, roomIndex) => sku.chamberNames[roomIndex] ?? chambers[roomIndex]?.name ?? ""),
              })) };
            })} aria-label={`${value}連`} />{value}連</label>)}</div>
              <p className="help" data-testid="total-fill">{chamberConfigActive
                ? `1枚あたり総充填量＝${form.chambers.map((chamber, index) => `${index + 1}室 ${formatNumber(Number(chamber.fill) || 0)}g`).join("＋")}＝${formatNumber(chamberTotalFill, 3)} g（比重1で換算）`
                : `1枚あたり総充填量（平均）＝${formatNumber(weightedAvgFill)}g × ${form.connected}＝${formatNumber(weightedAvgFill * Number(form.connected), 3)} g（比重1で換算）`}</p>
              {totalChambers !== null && bulkUsagePreview !== null ? (
                <p className="help" data-testid="connected-preview">総室数＝{formatNumber(form.quantity)}枚×{form.connected}＝{formatNumber(totalChambers)} 室 ／ バルク使用量（概算）＝{formatNumber(bulkUsagePreview)} g ／ 実効生産速度＝{formatNumber(effectiveProductionSpeedPerMinute)} 枚/分（{formatNumber(effectiveProductionSpeed)} 枚/h）</p>
              ) : null}
              {!chamberConfigActive && Number(form.bulkPrice) === 0 ? <p className="help">※バルク単価が0円のため、連結数を変えても金額は変化しません（使用量のみ変化）。金額に反映するには「バルク単価 (円/g)」を入力してください。</p> : null}
              {Number(form.connected) >= 2 ? (
                <label className="chamber-toggle">
                  <input
                    type="checkbox"
                    checked={form.chamberLiquidsEnabled}
                    onChange={(event) => {
                      const enabled = event.target.checked;
                      setForm((old) => {
                        if (!enabled) return { ...old, chamberLiquidsEnabled: false };
                        const count = Number(old.connected) || 1;
                        const chambers = Array.from({ length: count }, (_, index) => old.chambers[index] ?? {
                          name: old.chambers[0]?.name ?? "",
                          fill: old.chambers[0]?.fill ?? old.skus[0]?.fillMl ?? "3",
                          price: old.chambers[0]?.price ?? old.bulkPrice,
                        });
                        return { ...old, chamberLiquidsEnabled: true, chambers, skus: old.skus.map((sku) => ({
                          ...sku,
                          chamberNames: Array.from({ length: count }, (_, roomIndex) => sku.chamberNames[roomIndex] ?? chambers[roomIndex]?.name ?? ""),
                        })) };
                      });
                    }}
                  />
                  室ごとに異なる液体を設定（チェックしない場合はSKU充填量を全室へ適用）
                </label>
              ) : null}
              {chamberConfigActive ? (
                <div className="chamber-editor" data-testid="chamber-editor">
                  <p className="help">室ごとに異なる液体を設定できます。液体の種類ごとに初期投入・テスト充填が発生し、生産速度は最も多い室の充填量（ボトルネック）を基準にします。</p>
                  {form.chambers.map((chamber, index) => (
                    <div className="chamber-row" key={index}>
                      <span className="chamber-index">{index + 1}室</span>
                      <select
                        aria-label={`${index + 1}室の液体を液体マスタから選択`}
                        value=""
                        onChange={(event) => {
                          const liquid = liquidMaster.find((item) => item.id === event.target.value);
                          if (!liquid) return;
                          setForm((old) => ({ ...old, chambers: old.chambers.map((item, i) => i === index ? { ...item, name: liquid.name, price: liquid.unitPriceYen } : item) }));
                        }}
                      >
                        <option value="">液体マスタから選択</option>
                        {liquidMaster.map((liquid) => <option key={liquid.id} value={liquid.id}>{liquid.name}（{formatNumber(liquid.unitPriceYen)}円/g）</option>)}
                      </select>
                      <input aria-label={`${index + 1}室の液体名`} placeholder={`液体${index + 1}`} value={chamber.name} onChange={(event) => setForm((old) => ({ ...old, chambers: old.chambers.map((item, i) => i === index ? { ...item, name: event.target.value } : item) }))} />
                      <input aria-label={`${index + 1}室の充填量 g`} inputMode="decimal" value={chamber.fill} onChange={(event) => setForm((old) => ({ ...old, chambers: old.chambers.map((item, i) => i === index ? { ...item, fill: event.target.value } : item) }))} />
                      <span className="unit">g/室・比重1</span>
                      <input aria-label={`${index + 1}室のバルク単価 円/g`} inputMode="decimal" value={chamber.price} onChange={(event) => setForm((old) => ({ ...old, chambers: old.chambers.map((item, i) => i === index ? { ...item, price: event.target.value } : item) }))} />
                      <span className="unit">円/g</span>
                    </div>
                  ))}
                  {!chamberFillsValid ? <p className="error" role="alert" data-testid="chamber-fill-error">室ごとの充填量は0より大きい数値、バルク単価は0以上の数値で入力してください。</p> : null}
                  <details className="liquid-master">
                    <summary>液体マスタ管理</summary>
                    <div className="liquid-master-form">
                      <label>液体名<input value={liquidDraft.name} onChange={(event) => setLiquidDraft((old) => ({ ...old, name: event.target.value }))} /></label>
                      <label>バルク単価（円/g）<input inputMode="decimal" value={liquidDraft.unitPriceYen} onChange={(event) => setLiquidDraft((old) => ({ ...old, unitPriceYen: event.target.value }))} /></label>
                      <label className="wide">メモ<input value={liquidDraft.memo} onChange={(event) => setLiquidDraft((old) => ({ ...old, memo: event.target.value }))} /></label>
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => {
                          const name = liquidDraft.name.trim();
                          if (!name || !/^\d+(?:\.\d+)?$/.test(liquidDraft.unitPriceYen)) return;
                          setLiquidMaster(upsertLiquidMaster({ id: newLiquidMasterId(), name, unitPriceYen: liquidDraft.unitPriceYen, memo: liquidDraft.memo.trim() }));
                          setLiquidDraft({ name: "", unitPriceYen: "", memo: "" });
                        }}
                      >
                        登録
                      </button>
                    </div>
                    <ul className="liquid-master-list">
                      {liquidMaster.map((liquid) => (
                        <li key={liquid.id}>
                          <span>{liquid.name}（{formatNumber(liquid.unitPriceYen)}円/g）{liquid.memo ? ` ／ ${liquid.memo}` : ""}</span>
                          <button type="button" className="button secondary small" onClick={() => setLiquidMaster(removeLiquidMaster(liquid.id))}>削除</button>
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
              ) : null}
            </fieldset>
            <Field label="充填方式" htmlFor="method"><select id="method" value={form.method} onChange={(e) => set("method", e.target.value as "hopper" | "pressure")}><option value="hopper">ホッパ充填（初期2,000g・比重1）</option><option value="pressure">加圧充填（初期8,000g・比重1）</option></select></Field>
            <div className="field-row">
              <Field label="1回の充填列数 (列)" htmlFor="lanes">
                <input id="lanes" inputMode="numeric" aria-describedby="lanes-help" value={form.lanes} onChange={(e) => set("lanes", e.target.value)} />
                <p className="help" id="lanes-help">テスト充填は500回 × 列数 × 充填量としてバルク使用量に加算します。{Number(form.connected) === 3 && Number(form.lanes) === 4 ? "3連を3列で生産するときは充填列数を3にしてください（テスト充填量の計算に使います。実効速度は3連・4連とも基準速度の1/4で同じです）。" : null}</p>
              </Field>
            </div>
            <div className="field-row">
              <Field label="生産速度・1連基準 (枚/分)" htmlFor="production-speed">
                <input
                  id="production-speed"
                  inputMode="decimal"
                  aria-describedby="production-speed-help"
                  className={isPositiveDecimalInput(effectiveParameters.productionSpeedPerMinute) ? undefined : "invalid"}
                  value={effectiveParameters.productionSpeedPerMinute}
                  onChange={(e) => setParameter("productionSpeedPerMinute", e.target.value, "value")}
                />
                <p className="help" id="production-speed-help">
                  {productionSpeedManual ? "手動入力中。" : `充填量 ${formatNumber(weightedAvgFill > 0 ? weightedAvgFill : 3)}g の基準値を自動適用中。`}
                  ルール：1〜2g=120枚/分、3〜4g=100枚/分、4.1g以上=80枚/分。マウスウォッシュ用 40×145 は60枚/分。
                  {productionSpeedManual ? (
                    <button className="button secondary small" type="button" onClick={() => { setProductionSpeedManual(false); setParameters((old) => ({ ...old, productionSpeedPerMinute: formatNumber(recommendedProductionSpeed, 0) })); }}>充填量基準速度に戻す</button>
                  ) : null}
                </p>
              </Field>
              <div className="field">
                <span>実効生産速度（{form.connected}連）</span>
                <p className="effective-speed" data-testid="effective-speed">{formatNumber(effectiveProductionSpeedPerMinute)} 枚/分（{formatNumber(effectiveProductionSpeed)} 枚/h）</p>
                <p className="help">1回に作れる製品数は1連=4個／2連=2個／3連・4連=1個です。3列でも4列でも1回に1個しか出来ないため、3連と4連の速度は同じ（基準速度の1/4）になります。</p>
              </div>
            </div>
            <div className="field-row">
              {chamberConfigActive
                ? <div className="field"><span>バルク単価 (円/g)</span><p className="help" data-testid="bulk-price-note">バルク単価は室ごとの液体設定の各行で入力します（ここでは入力しません）。</p></div>
                : <Field label="バルク単価 (円/g)" htmlFor="bulk"><input id="bulk" inputMode="decimal" value={form.bulkPrice} onChange={(e) => setForm((old) => ({ ...old, bulkPrice: e.target.value, skus: old.skus.map((sku) => ({ ...sku, bulkUnitPrice: e.target.value })) }))} /></Field>}
            </div>
            <div className="setup-input-group" data-testid="setup-input-group">
              <p className="setup-input-title">セットアップ費用</p>
              <div className="setup-input-grid">
                <Field label="費用 (円/個)" htmlFor="setup-cost">
                  <input id="setup-cost" inputMode="decimal" value={form.setupCost} onChange={(e) => set("setupCost", e.target.value)} />
                </Field>
                <Field label="数 (個)" htmlFor="setup-quantity">
                  <input id="setup-quantity" inputMode="numeric" value={form.setupQuantity} onChange={(e) => set("setupQuantity", e.target.value)} />
                </Field>
              </div>
            </div>
            <details className="parameters" data-testid="parameters">
              <summary>計算パラメータ調整</summary>
                  {parameterGroups.map((group) => (
                <fieldset className="parameter-group" key={group.title}>
                  <legend>{group.title}</legend>
                  {group.fields.filter((field) => field.key !== "sellerProfitRate" || resultPrintingMethod === "gravure").map((field) => (
                    <label key={field.key} className="parameter-label">
                      {field.label}
                      <input
                        className={isNonNegativeDecimalInput(parameters[field.key]) ? undefined : "invalid"}
                        inputMode="decimal"
                        value={field.value(parameters)}
                        onChange={(event) => setParameter(field.key, event.target.value, field.key === "lossRate" || field.key === "bulkLossRate" ? "percent" : "value")}
                      />
                    </label>
                  ))}
                  {group.title === "フィルム" && resultPrintingMethod === "gravure" ? (
                    <fieldset className="parameter-group" data-testid="gravure-parameters">
                      <legend>グラビアロール</legend>
                      {kMasterApplied ? <p className="badge active" data-testid="k-master-applied">マスター適用中</p> : null}
                      {kMasterUnavailable ? <p className="error" role="alert" data-testid="k-master-unavailable">KマスターAPIが利用できません。既定値を表示中です。</p> : null}
                      <label className="parameter-label">PET 単価 (円/kg)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.petUnitPriceYenPerKg} onChange={(e) => setGravureParameters((old) => ({ ...old, petUnitPriceYenPerKg: e.target.value }))} /></label>
                      <label className="parameter-label">AL 単価 (円/kg)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.alUnitPriceYenPerKg} onChange={(e) => setGravureParameters((old) => ({ ...old, alUnitPriceYenPerKg: e.target.value }))} /></label>
                      <label className="parameter-label">LLDPE 単価 (円/kg)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.lldpeUnitPriceYenPerKg} onChange={(e) => setGravureParameters((old) => ({ ...old, lldpeUnitPriceYenPerKg: e.target.value }))} /></label>
                      <label className="parameter-label">印刷単価 (円/m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.printingUnitPriceYenPerM} onChange={(e) => setGravureParameters((old) => ({ ...old, printingUnitPriceYenPerM: e.target.value }))} /></label>
                      <label className="parameter-label">ラミ単価 AL有 (円/m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.laminationUnitPriceYenPerMWithAl} onChange={(e) => setGravureParameters((old) => ({ ...old, laminationUnitPriceYenPerMWithAl: e.target.value }))} /></label>
                      <label className="parameter-label">ラミ単価 AL無 (円/m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.laminationUnitPriceYenPerMWithoutAl} onChange={(e) => setGravureParameters((old) => ({ ...old, laminationUnitPriceYenPerMWithoutAl: e.target.value }))} /></label>
                      <label className="parameter-label">新規銅版単価 (円)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.newCopperPlateUnitPriceYen} onChange={(e) => setGravureParameters((old) => ({ ...old, newCopperPlateUnitPriceYen: e.target.value }))} /></label>
                      <label className="parameter-label">標準納品パターン (m)<input inputMode="decimal" readOnly value={formatNumber(normalizedGravureParameters.deliverablePatternLengthM)} /></label>
                      <label className="parameter-label">標準製作ロット (m)<input inputMode="decimal" readOnly value={formatNumber(normalizedGravureParameters.productionPatternLengthM)} /></label>
                      <label className="parameter-label">小幅閾値 (mm)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.smallWidthThresholdMm} onChange={(e) => setGravureParameters((old) => ({ ...old, smallWidthThresholdMm: e.target.value }))} /></label>
                      <label className="parameter-label">小幅納品パターン (m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.smallWidthOrderPatternLengthM} onChange={(e) => setGravureParameters((old) => ({ ...old, smallWidthOrderPatternLengthM: e.target.value }))} /></label>
                      <label className="parameter-label">小幅製作ロット (m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.smallWidthProductionPatternLengthM} onChange={(e) => setGravureParameters((old) => ({ ...old, smallWidthProductionPatternLengthM: e.target.value }))} /></label>
                      <label className="parameter-label">小幅固定製造単価 (원/m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.smallWidthManufacturerUnitPriceKRWPerM} onChange={(e) => setGravureParameters((old) => ({ ...old, smallWidthManufacturerUnitPriceKRWPerM: e.target.value }))} /></label>
                      <label className="parameter-label">海外配送単位 (m)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.overseasShippingUnitM} onChange={(e) => setGravureParameters((old) => ({ ...old, overseasShippingUnitM: e.target.value }))} /></label>
                      <label className="parameter-label">海外配送費 / 回 (円)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.overseasShippingPerTripYen} onChange={(e) => setGravureParameters((old) => ({ ...old, overseasShippingPerTripYen: e.target.value }))} /></label>
                      <label className="parameter-label">製造マージン率 (%)<input inputMode="decimal" readOnly={kMasterApplied} value={formatNumber(Number(normalizedGravureParameters.manufacturerMarginRate) * 100, 3)} onChange={(e) => setGravureParameters((old) => ({ ...old, manufacturerMarginRate: formatNumber(Number(e.target.value) / 100, 6) }))} /></label>
                      <label className="parameter-label">관세율 (%)<input inputMode="decimal" readOnly={kMasterApplied} value={formatNumber(Number(normalizedGravureParameters.customsRate) * 100, 3)} onChange={(e) => setGravureParameters((old) => ({ ...old, customsRate: formatNumber(Number(e.target.value) / 100, 6) }))} /></label>
                      <label className="parameter-label">為替 (100円=원)<input inputMode="decimal" readOnly={kMasterApplied} value={normalizedGravureParameters.krwPer100Yen} onChange={(e) => setGravureParameters((old) => ({ ...old, krwPer100Yen: e.target.value }))} /></label>
                      <p className="help">初期値は100円=850원で換算しました。固定構成は PET12+AL7+PET12+LLDPE50 です。</p>
                    </fieldset>
                  ) : null}
                  {group.title === "加工・固定費" ? (
                    <div className="machine-breakdown" data-testid="machine-breakdown">
                      <p className="help">
                        機械チャージ＝(年間減価償却＋年間電気代)÷年間稼働時間で自動計算します。
                        5項目すべて設計ドキュメント6.3「機械関連」の初期値です。月額賃借料は含みません。
                      </p>
                      {(Object.keys(MACHINE_BREAKDOWN_LABELS) as MachineBreakdownKey[]).map((key) => (
                        <label key={key} className="parameter-label">
                          {MACHINE_BREAKDOWN_LABELS[key]}
                          <input
                            className={key === "usefulLifeYears" || key === "annualOperatingHours"
                              ? (Number(machineBreakdown[key]) > 0 ? undefined : "invalid")
                              : (isNonNegativeDecimalInput(machineBreakdown[key]) ? undefined : "invalid")}
                            inputMode="decimal"
                            value={machineBreakdown[key]}
                            onChange={(event) => setMachineBreakdownField(key, event.target.value)}
                          />
                        </label>
                      ))}
                      <p className="machine-breakdown-result" data-testid="machine-charge-result">
                        機械チャージ（自動計算）＝({annualDepreciation ? formatCurrency(displayAmount(annualDepreciation.toString())) : "-"}＋{annualElectricity ? formatCurrency(displayAmount(annualElectricity.toString())) : "-"})÷{formatNumber(machineBreakdown.annualOperatingHours)}h
                        {machineChargeFromBreakdown ? <>＝<strong>{formatCurrency(displayAmount(machineChargeFromBreakdown))} /時間</strong></> : "＝-"}
                      </p>
                    </div>
                  ) : null}
                  {group.title === "フィルム" ? (
                    <div className="film-price-table" data-testid="film-price-table">
                      {filmUnitPricesTouched ? <p className="help">手入力単価での見積発行には原反マスター管理者のサーバー計算が必要です。</p> : null}
                      <div className="film-price-row head" role="row">
                        <span>価格帯 / 発注長</span>
                        <span>500m帯</span>
                        <span>1000m帯</span>
                        <span>1500m帯</span>
                      </div>
                      {(["lte570", "571to740"] as const).map((band) => (
                        <div className="film-price-row" role="row" key={band}>
                          <span>{band === "lte570" ? "570mm以下" : "571〜740mm"}</span>
                          {(["500", "1000", "1500"] as const).map((lengthBand) => (
                            <input
                              key={lengthBand}
                              aria-label={`${band === "lte570" ? "570mm以下" : "571〜740mm"} ${lengthBand}m帯 単価 (円/m)`}
                              className={isNonNegativeDecimalInput(parameters.filmUnitPrices[band][lengthBand]) ? undefined : "invalid"}
                              inputMode="decimal"
                              value={parameters.filmUnitPrices[band][lengthBand]}
                              onChange={(event) => setFilmUnitPrice(band, lengthBand, event.target.value)}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </fieldset>
              ))}
              <button className="button secondary small" type="button" onClick={() => { setParameters(defaultParameters); setMachineBreakdown({ ...MACHINE_BREAKDOWN_DEFAULTS }); setProductionSpeedManual(false); setFilmUnitPricesTouched(false); }}>初期値に戻す</button>
            </details>
          </section>
          <section className="panel" aria-labelledby="result-title">
	            <p className="input-summary" data-testid="input-summary">{`${form.widthMm}×${form.lengthMm} / ${form.connected}連 / ${formatNumber(form.quantity)}枚 / ${resultPrintingMethod === "gravure" ? "グラビア印刷" : "デジタル印刷"} / SKU ${form.skuCount}件（${form.skus.map((sku, index) => `${skuDisplayName(index)} ${formatNumber(sku.quantity)}枚`).join("＋")}）`}</p>
	            {serverResult && staleResult ? (
	              <div className="stale-recalc-banner" role="alert" data-testid="stale-input-warning">
	                <div>
	                  <strong>入力内容が変わりました。</strong>
	                  <p>古い候補・原価・見積りは使えません。今すぐ再計算して結果を更新してください。</p>
	                </div>
	                <button
	                  className="button needs-recalc"
	                  type="submit"
	                  data-testid="stale-recalc-button"
	                  disabled={blocker || pending}
	                >
	                  {pending ? "計算中..." : "今すぐ再計算"}
	                </button>
	              </div>
	            ) : null}
	            <div className="result-header" data-testid="server-result" data-state={staleResult ? "stale" : pending ? "calculating" : serverResult ? "calculated" : "not_calculated"}>
	              <h2 id="result-title">原価・利益試算</h2>
	              <span className="result-status">
		                <span>{pending ? "計算中" : staleResult ? "再計算が必要" : needsCandidateSelection ? "調達プラン選択待ち" : serverResult ? `サーバー計算済み ${calculatedAt ?? ""}` : "サーバー再計算待ち"}</span>
	              </span>
            </div>
            {calculationError ? (
              <p className="error" role="alert" data-testid="calculation-error">
                {calculationError.message}
              </p>
            ) : null}
            {needsCandidateSelection ? (
              <div className="empty" data-testid="candidate-selection-required">
                <p>現在の条件で使う調達プランを選んでください。</p>
                <button type="button" className="button secondary small" onClick={() => setRecommendationModalOpen(true)}>
                  フィルム候補を見る
                </button>
              </div>
            ) : !resultShown ? <div className="empty">「サーバーで再計算する」を実行すると結果を表示します。</div> : pending ? <div className="skeleton" aria-live="polite"><div /><div style={{ width: "70%" }} /><div style={{ width: "45%" }} /></div> : (
              <>
                <p className="total-label">
                  {serverResult?.selectedCandidateId
                    ? <>元入力 {formatNumber(serverResult.originalResult.quantity)} 枚 ／ 選択後発注 {formatNumber(resultShown.quantity)} 枚</>
                    : <>発注数量 {formatNumber(resultShown.quantity)} 枚</>}
                </p>
                {selectedShortageReference ? (
                  <p className="quote-gate" role="alert" data-testid="shortage-candidate-warning">
                    数量調整プランです。元入力 {formatNumber(serverResult!.originalResult.quantity)} 枚に対して選択後発注 {formatNumber(resultShown.quantity)} 枚を左側入力へ反映しました。以後の原価・見積は {formatNumber(resultShown.quantity)} 枚基準で計算します。
                  </p>
                ) : null}
	                {serverResult?.selectedCandidateId ? (
	                  <HoverInfo
	                    label="選択候補"
	                    testId="active-candidate-note"
	                  >
	                    選択候補（{resultPrintingMethod === "gravure" ? "グラビア印刷" : "デジタル印刷"}）基準で表示しています。選択後の発注数量 {formatNumber(resultShown.quantity)} 枚を左側入力へ反映しました。元の入力は {formatNumber(serverResult.originalResult.quantity)} 枚です。「元の数量へ戻る」で復元できます。
	                  </HoverInfo>
	                ) : null}
	                <p className="total">
	                  <span className="total-sub">
	                    総原価 <strong>{formatCurrency(displayAmount(resultShown.costTotal))}</strong> ／ フィルム発注 {formatNumber(resultShown.film.orderLengthM)}m ／ 製造計画 {formatNumber(resultShown.quantity)} 枚
                    {resultPrintingMethod === "gravure" && resultShown.recommendedQuantity
                      ? ` ／ 製作可能 ${formatNumber(resultShown.recommendedQuantity)} 枚（在庫余剰 ≈ ${formatNumber(Decimal.max(D(resultShown.recommendedQuantity).minus(resultShown.quantity), D(0)).toString())} 枚）`
                      : `（製造可能 ${formatNumber(resultShown.film.actualQuantity)} 枚・${
                        D(resultShown.film.actualQuantity).lt(D(resultShown.quantity))
                          ? `不足 ≈ ${formatNumber(D(resultShown.quantity).minus(D(resultShown.film.actualQuantity)).toString())} 枚`
                          : `余剰 ≈ ${formatNumber(D(resultShown.film.actualQuantity).minus(D(resultShown.quantity)).toString())} 枚`
                      }）`}
	                  </span>
	                </p>
		                <div className="result-summary-layout" data-testid="price-profit-summary">
		                  <section className="result-summary-panel" data-testid="unit-cost-summary" aria-labelledby="result-cost-title">
		                    <div className="result-summary-head">
		                      <span id="result-cost-title">原価 / COST</span>
		                      <strong>{formatCurrency(displayAmount(resultShown.totalCostPerPiece), 2)} /枚</strong>
		                      <small>総原価 {formatCurrency(displayAmount(resultShown.costTotal))} ÷ {formatNumber(resultShown.quantity, 0)}枚</small>
		                    </div>
		                    <div className="result-metric-grid">
		                      <div className="result-metric-card">
		                        <span>パウチ変動費</span>
		                        <strong>{formatCurrency(displayAmount(pouchUnitCostPerPiece), 2)} /枚</strong>
		                        <small>
		                          フィルム {formatCurrency(displayAmount(resultShown.costPerPieceComponents.film), 2)}
		                          ＋バルク {formatCurrency(displayAmount(resultShown.costPerPieceComponents.bulk), 2)}
		                          ＋加工 {formatCurrency(displayAmount(resultShown.costPerPieceComponents.variableProcessing), 2)}
		                        </small>
		                      </div>
		                      <div className="result-metric-card">
		                        <span>初期費用単価</span>
		                        <strong>{formatCurrency(displayAmount(initialUnitCostPerPiece), 2)} /枚</strong>
		                        <small>
		                          段取り {formatCurrency(displayAmount(resultShown.costPerPieceComponents.fixedLot), 2)}
		                          ＋金型 {formatCurrency(displayAmount(resultShown.costPerPieceComponents.custom), 2)}
		                          ＋銅版 {formatCurrency(displayAmount(resultShown.costPerPieceComponents.copperPlate), 2)}
		                          ＋セットアップ {formatCurrency(displayAmount(resultShown.costPerPieceComponents.setup), 2)}
		                        </small>
		                      </div>
		                    </div>
		                  </section>
		                  <section className="result-summary-panel" data-testid="sales-summary" aria-labelledby="result-sales-title">
		                    <div className="result-summary-head sales">
		                      <span id="result-sales-title">販売・利益 / SALES</span>
		                      <strong>{quotationPreview ? formatCurrency(quotationPreview.display.pricePerPiece, 2) : "-"} /枚</strong>
		                      <small>{quotationPreview ? `見積小計 ${formatCurrency(quotationPreview.display.subtotal)} ÷ ${formatNumber(resultShown.quantity, 0)}枚` : "見積プレビュー未作成"}</small>
		                    </div>
		                    <div className="result-metric-grid">
		                      <div className="result-metric-card">
		                        <span>パウチ販売単価（バルク・セットアップ・金型・銅版は含まない）</span>
		                        <strong>{quotationPreview ? formatCurrency(quotationPreview.display.pouchPricePerPiece, 2) : "-"} /枚</strong>
		                        <small>{quotationPreview ? `（充填加工 ${formatCurrency(quotationPreview.display.fillingAmount)} + フィルム ${formatCurrency(quotationPreview.display.filmAmount)}）÷ ${formatNumber(resultShown.quantity, 0)}枚` : "充填加工＋フィルムのみ"}</small>
		                      </div>
		                      <div className="result-metric-card metric-accent">
		                        <span>総費用込販売単価（全ライン含む）</span>
		                        <strong>{quotationPreview ? formatCurrency(quotationPreview.display.pricePerPiece, 2) : "-"} /枚</strong>
		                        <small>充填加工＋バルク＋フィルム＋セットアップ＋金型＋銅版</small>
		                      </div>
		                      <div className="result-metric-card">
		                        <span>1枚あたり利益（税抜）</span>
		                        <strong>{quotationPreview ? formatCurrency(quotationPreview.pricePerPiece.minus(resultShown.totalCostPerPiece).toString(), 2) : "-"} /枚</strong>
		                        <small>{quotationPreview ? `¥${quotationPreview.display.pricePerPiece} − ¥${resultShown.totalCostPerPiece}` : "総費用込販売単価 − 総原価単価"}</small>
		                      </div>
		                      <div className="result-metric-card">
		                        <span>総利益（税抜）</span>
		                        <strong>{quotationPreview ? formatCurrency(quotationPreview.pricePerPiece.minus(resultShown.totalCostPerPiece).times(resultShown.quantity).toString(), 0) : "-"}</strong>
		                        <small>{quotationPreview ? `1枚利益 × ${formatNumber(resultShown.quantity, 0)}枚` : "1枚あたり利益 × 発注枚数"}</small>
		                      </div>
		                    </div>
		                  </section>
		                </div>
	                <HoverInfo
	                  label="調達パターン"
	                  testId="delivery-pattern-note"
	                >
	                  {resultPrintingMethod === "gravure"
	                  ? resultShown.sasche
	                    ? (() => {
	                      const outputParts = resultShown.sasche.skuOutputLengthsM ?? [resultShown.film.orderLengthM];
	                      const outputText = outputParts.length > 1
	                        ? `${outputParts.map((length) => formatNumber(length)).join(" + ")}＝合計 ${formatNumber(resultShown.film.orderLengthM)}m`
	                        : `出荷長 ${formatNumber(resultShown.film.orderLengthM)}m`;
	                      return outputParts.length > 1
	                        ? `国内調達はSKUごとに独立発注します。幅${formatNumber(resultShown.sasche.matchedWidthMm)}mm ／ ${formatNumber(resultShown.sasche.laneCount)}丁の固定出荷パターンを使い、SKUごとの出荷長は ${outputText} です。必要納品長 ${formatNumber(resultShown.film.requiredLengthM)}m に対する未使用長さは ${formatNumber(resultShown.film.lossM)}m、稼働率は ${formatNumber(D(resultShown.film.requiredLengthM).div(resultShown.film.effectiveLengthM).times(100).toString(), 1)}%です。`
	                        : `国内調達は幅${formatNumber(resultShown.sasche.matchedWidthMm)}mm ／ ${formatNumber(resultShown.sasche.laneCount)}丁 ／ ${formatNumber(resultShown.sasche.printTierM)}m印刷グレードの固定出荷パターン（出荷長 ${formatNumber(resultShown.film.orderLengthM)}m）を採用しています。必要納品長 ${formatNumber(resultShown.film.requiredLengthM)}m に対する未使用長さは ${formatNumber(resultShown.film.lossM)}m、稼働率は ${formatNumber(D(resultShown.film.requiredLengthM).div(resultShown.film.effectiveLengthM).times(100).toString(), 1)}%です。`;
	                    })()
	                    : `グラビアは、幅${formatNumber(normalizedGravureParameters.smallWidthThresholdMm)}mm以下で必要納品長が5,500mを超える場合は${formatNumber(normalizedGravureParameters.smallWidthOrderPatternLengthM)}m納品・${formatNumber(normalizedGravureParameters.smallWidthProductionPatternLengthM)}m製作に切り替えます。それ以外は5,500m納品・6,000m製作パターンです。現在 ${formatNumber(resultShown.orderPatternCount ?? 1)} パターン（納品合計 ${formatNumber(resultShown.film.effectiveLengthM)}m / 製作合計 ${formatNumber(resultShown.film.orderLengthM)}m）です。推奨発注数量は ${formatNumber(resultShown.recommendedQuantity ?? resultShown.quantity)} 枚です。`
	                  : "「単価計算用数量」は発注したフィルムから実際に作れる枚数（ロス控除後・500枚単位）です。フィルム発注を100m単位で切り上げるため、発注枚数より多くなることがあります。"}
	                </HoverInfo>
                <div className="cost-breakdown">
                  <details className="cost-block" data-testid="cost-processing">
                    <summary><h3>① 加工費（人件費・機械）</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.variableProcessing))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.variableProcessing))} /枚）</small></span></summary>
                    <table className="table breakdown-table">
                      <thead><tr><th scope="col">項目</th><th scope="col">単価</th><th scope="col">1枚あたり</th><th scope="col">金額</th></tr></thead>
                      <tbody>
                        <tr><td>生産人件費</td><td>{formatCurrency(displayAmount(parameters.laborPerHour))} /h</td><td>生産 {formatNumber(resultShown.productionHours)}h</td><td>{formatCurrency(displayAmount(D(parameters.laborPerHour).times(resultShown.productionHours).toString()))}</td></tr>
                        <tr><td>検品人件費</td><td>{formatCurrency(displayAmount(parameters.laborPerHour))} /h</td><td>検品 {formatNumber(resultShown.inspectionHours)}h（稼働生産数 {formatNumber(resultShown.productionRunQuantity)}枚 × {form.connected}連 ÷ {formatNumber(parameters.inspectionSpeed)}枚/h・1室ずつ検品）</td><td>{formatCurrency(displayAmount(D(parameters.laborPerHour).times(resultShown.inspectionHours).toString()))}</td></tr>
                        <tr><td>機械費（減価償却＋電気代・稼働分）</td><td>{formatCurrency(displayAmount(parameters.machineChargePerHour))} /h</td><td>生産 {formatNumber(resultShown.productionHours)}h</td><td>{formatCurrency(displayAmount(D(parameters.machineChargePerHour).times(resultShown.productionHours).toString()))}</td></tr>
                      </tbody>
                    </table>
                    <p className="chain">実効生産速度＝基準 {formatNumber(resultShown.baseProductionSpeedPerMinute)}枚/分 × 60 ＝ {formatNumber(Number(resultShown.baseProductionSpeedPerMinute) * 60)}枚/h（1連基準）× {formatNumber(Number(CONNECTED_PRODUCTION_SPEED_FACTOR[Number(form.connected) as 1 | 2 | 3 | 4]), 2)}（{form.connected}連） ＝ {formatNumber(resultShown.effectiveProductionSpeed)} 枚/h（{formatNumber(Number(resultShown.effectiveProductionSpeed) / 60)} 枚/分）。1回に作れる製品数は1連=4個／2連=2個／3連・4連=1個のため、3連と4連は同じ速度です。</p>
                    <p className="chain">生産時間＝稼働生産数 ÷ 実効速度 ＝ {formatNumber(resultShown.productionRunQuantity)}枚 ÷ {formatNumber(resultShown.effectiveProductionSpeed)}枚/h ＝ {formatNumber(resultShown.productionHours)}h。稼働生産数は発注 {formatNumber(resultShown.quantity)}枚 ÷ (1−ロス{formatNumber(Number(parameters.lossRate) * 100, 3)}%)＝ロス分のパウチも実際に機械へ流すための数です。</p>
                    <p className="chain">検品時間＝稼働生産数 × 連結数 ÷ 検品速度 ＝ {formatNumber(resultShown.productionRunQuantity)}枚 × {form.connected}連 ÷ {formatNumber(parameters.inspectionSpeed)}枚/h ＝ {formatNumber(resultShown.inspectionHours)}h。検品は1室（各列）ずつ行うため、{form.connected}連は検品対象が{form.connected}倍になります。</p>
                  </details>
                  <details className="cost-block" data-testid="cost-fixed">
                    <summary><h3>② 段取り・清掃費（ロット1回ごとの固定費）</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.fixedLot))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.fixedLot))} /枚）</small></span></summary>
                    <table className="table breakdown-table">
                      <thead><tr><th scope="col">項目</th><th scope="col">時間</th><th scope="col">単価</th><th scope="col">金額</th></tr></thead>
                      <tbody>
                        <tr><td>固定人件費</td><td>{formatNumber(parameters.setupTime)}h ＋ {formatNumber(parameters.cleanupTime)}h</td><td>{formatCurrency(displayAmount(parameters.laborPerHour))} /h</td><td>{formatCurrency(displayAmount(D(parameters.laborPerHour).times(D(parameters.setupTime).plus(parameters.cleanupTime)).toString()))}</td></tr>
                        <tr><td>機械費のうち減価償却</td><td>{formatNumber(D(parameters.setupTime).plus(parameters.cleanupTime).toString())}h</td><td>{depreciationPerHour ? formatCurrency(displayAmount(depreciationPerHour.toString())) : "-"} /h</td><td>{depreciationPerHour ? formatCurrency(displayAmount(depreciationPerHour.times(D(parameters.setupTime).plus(parameters.cleanupTime)).toString())) : "-"}</td></tr>
                        <tr><td>機械費のうち電気代</td><td>{formatNumber(D(parameters.setupTime).plus(parameters.cleanupTime).toString())}h</td><td>{electricityPerHour ? formatCurrency(displayAmount(electricityPerHour.toString())) : "-"} /h</td><td>{electricityPerHour ? formatCurrency(displayAmount(electricityPerHour.times(D(parameters.setupTime).plus(parameters.cleanupTime)).toString())) : "-"}</td></tr>
                        <tr><td>合計（ロット1回）</td><td>{formatNumber(D(parameters.setupTime).plus(parameters.cleanupTime).toString())}h</td><td>—</td><td>{formatCurrency(displayAmount(resultShown.costComponents.fixedLot))}</td></tr>
                      </tbody>
                    </table>
                    <p className="chain">この費用は、ロットを始めるときの準備と終わったあとの清掃にかかる費用です。{formatNumber(D(parameters.setupTime).plus(parameters.cleanupTime).toString())}時間のあいだ、作業員の人件費がかかり、機械も占有して動くため、機械費（減価償却と電気代）も時間に比例して加算します。発注数量に関係なく、ロット1回ごとに固定で発生します。</p>
                    {resultShown ? (
                      <p className="chain" data-testid="machine-time-chain">
                        機械費は稼働時間に比例します。このロットで機械を占有する時間は、段取り・清掃 {formatNumber(D(parameters.setupTime).plus(parameters.cleanupTime).toString())}時間と生産 {formatNumber(resultShown.productionHours)}時間（稼働生産数 {formatNumber(resultShown.productionRunQuantity)}枚 ÷ 実効速度 {formatNumber(resultShown.effectiveProductionSpeed)}枚/時）を合わせた {formatNumber(Number(resultShown.productionHours) + Number(parameters.setupTime) + Number(parameters.cleanupTime))}時間です。よって機械費合計は {formatCurrency(displayAmount(D(resultShown.productionHours).plus(D(parameters.setupTime).plus(parameters.cleanupTime)).times(parameters.machineChargePerHour).toString()))} になります。生産分は①の機械費の行に、段取り・清掃分はこの表に含めています。
                      </p>
                    ) : null}
                  </details>
                  {serverResult && !staleResult ? (
                    <div className="recommendation-collapsed" data-testid="selected-candidate-summary">
                      <strong>
                        {isInputBasisSelection
                          ? originalRouteText
                          : candidateRouteText(serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId)!)}
                      </strong>
                      <span>
                        {formatNumber(isInputBasisSelection ? serverResult.originalResult.quantity : serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId)?.adjustedQuantity ?? 0, 0)}枚 ／
                        {formatNumber(isInputBasisSelection ? serverResult.originalResult.film.orderLengthM : serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId)?.orderLengthM ?? 0, 0)}m ／
                        {formatCurrency(isInputBasisSelection ? serverResult.originalResult.film.filmCostPerPiece : serverResult.candidates.find((candidate) => candidate.id === serverResult.selectedCandidateId)?.filmCostPerPieceYen ?? 0, 2)}/枚
                        ／ 総原価 {formatCurrency(displayAmount(resultShown.costTotal), 0)}
                      </span>
                      <div className="recommendation-collapsed-actions">
                        <button
                          className="button secondary small"
                          type="button"
                          data-testid="candidate-recompare"
                          onClick={() => void refreshCandidates()}
                          disabled={pending || selecting}
                        >
	                          候補を再取得
                        </button>
                        {serverResult.selectedCandidateId ? (
                          <button className="button secondary small" type="button" onClick={clearCandidate} disabled={pending}>元の数量へ戻る</button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <details className="cost-block" data-testid="cost-film">
                    <summary><h3>③ フィルム費用</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.film))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.film))} /枚）</small></span></summary>
                    <table className="table breakdown-table">
                      <thead><tr><th scope="col">項目</th><th scope="col">単価</th><th scope="col">数量</th><th scope="col">金額</th></tr></thead>
                      <tbody>
                        <tr><td>フィルム代</td><td>{formatCurrency(displayAmount(resultShown.film.unitPrice))} /m</td><td>{formatNumber(resultShown.film.orderLengthM)} m</td><td>{formatCurrency(displayAmount(resultPrintingMethod === "gravure" ? resultShown.film.filmTotal : resultShown.film.filmBaseCost))}</td></tr>
                        {resultPrintingMethod !== "gravure" ? (
                          <>
                            <tr><td>国内配送</td><td>{formatCurrency(displayAmount(parameters.domesticShippingPerTrip))} /回</td><td>{formatNumber(resultShown.film.shippingTrips)} 回</td><td>{formatCurrency(displayAmount(resultShown.film.domesticShipping))}</td></tr>
                            <tr><td>海外配送</td><td>{formatCurrency(displayAmount(parameters.overseasShippingPerTrip))} /回</td><td>{formatNumber(resultShown.film.shippingTrips)} 回</td><td>{formatCurrency(displayAmount(resultShown.film.overseasShipping))}</td></tr>
                            <tr><td>通関料</td><td>—</td><td>—</td><td>{formatCurrency(displayAmount(resultShown.film.customs))}</td></tr>
                            <tr><td><strong>フィルム費用合計</strong></td><td>—</td><td>—</td><td><strong>{formatCurrency(displayAmount(resultShown.costComponents.film))}</strong></td></tr>
                          </>
                        ) : (
                          null
                        )}
                      </tbody>
                    </table>
                    <p className="chain">{resultPrintingMethod === "gravure" ? "グラビア／Y調達のフィルム費用合計は円単位に四捨五入しています。" : "デジタルのフィルム費用合計は内部計算値をそのまま使用します。"}</p>
                    <div className="chain-steps" data-testid="film-loss-chain">
                      {(() => {
                        const f = resultShown.film;
                        const sumRounded = f.skuCosts.reduce((total, sku) => total + Math.ceil(Number(sku.requiredLengthM) / 100) * 100, 0);
                        const smallWidthYenPerMeter = D(normalizedGravureParameters.smallWidthManufacturerUnitPriceKRWPerM)
                          .times(100)
                          .div(normalizedGravureParameters.krwPer100Yen);
                        const smallWidthManufacturingSaleYen = smallWidthYenPerMeter.times(f.orderLengthM);
                        const smallWidthShippingYen = D(f.overseasShipping);
                        const smallWidthManufacturerSalePriceYen = smallWidthManufacturingSaleYen.plus(D(resultShown.sellerProfitCost));
                        return (
                          <>
                            {resultPrintingMethod === "gravure" ? (
                              resultShown.sasche ? (
                                <>
                                  <p>① 必要納品長は合計 {formatNumber(f.requiredLengthM)}m です。</p>
                                  <p>
                                    ② 国内調達はSKUごとに独立発注です。ロールをSKU間で共用できないため、幅{formatNumber(resultShown.sasche.matchedWidthMm)}mm・{formatNumber(resultShown.sasche.laneCount)}丁の固定出荷パターンをSKUごとに選びます。
                                    {(() => {
                                      const outputParts = resultShown.sasche.skuOutputLengthsM ?? [f.effectiveLengthM];
                                      return outputParts.length > 1
                                        ? `採用出荷長は ${outputParts.map((length) => formatNumber(length)).join(" + ")}＝合計 ${formatNumber(f.effectiveLengthM)}m です。`
                                        : `採用出荷長は ${formatNumber(f.effectiveLengthM)}m です。`;
                                    })()}
                                  </p>
                                  <p>③ 出荷長 {formatNumber(f.effectiveLengthM)}m から必要納品長 {formatNumber(f.requiredLengthM)}m を差し引いた未使用長さは {formatNumber(f.lossM)}m です。</p>
                                  <p>④ フィルム代＝出荷長 {formatNumber(f.effectiveLengthM)}m × 販売m単価 {formatCurrency(displayAmount(f.unitPrice), 2)}＝{formatCurrency(displayAmount(f.filmTotal))}。この金額は確定した調達条件に基づき、通関料・海外配送費を加算しません。銅版費は別計上します。</p>
                                  <p>⑤ 稼働率＝必要納品長 {formatNumber(f.requiredLengthM)}m ÷ 出荷長 {formatNumber(f.effectiveLengthM)}m＝{formatNumber(D(f.requiredLengthM).div(f.effectiveLengthM).times(100).toString(), 1)}%です。</p>
                                </>
                              ) : (
                                <>
                                  <p>① 必要納品長は合計 {formatNumber(f.requiredLengthM)}m です。</p>
                                  {resultShown.gravure?.smallWidthTier ? (
                                    <p>② パウチ幅が小幅閾値以下で、必要納品長が標準5,500mを超えたため、{formatNumber(normalizedGravureParameters.smallWidthOrderPatternLengthM)}m納品・{formatNumber(normalizedGravureParameters.smallWidthProductionPatternLengthM)}m製作パターンを使います。発注パターン {formatNumber(resultShown.orderPatternCount ?? 1)} 回 → 納品可能 {formatNumber(f.effectiveLengthM)}m / 製作 {formatNumber(f.orderLengthM)}m です。</p>
                                  ) : (
                                    <p>② 5,500m発注パターンへ切り上げます。発注パターン {formatNumber(resultShown.orderPatternCount ?? 1)} 回 → 納品可能 {formatNumber(f.effectiveLengthM)}m / 製作 {formatNumber(f.orderLengthM)}m です。</p>
                                  )}
                                  <p>③ 製作長 {formatNumber(f.orderLengthM)}m の中にロス {formatNumber(f.lossM)}m が含まれます。</p>
                                  {resultShown.gravure?.smallWidthTier ? (
                                    <>
                                      <p>④-1 <strong>製造者販売価格</strong>＝{formatCurrency(smallWidthManufacturerSalePriceYen.toString(), 2)}</p>
                                      <p>④-2 通関料＝{formatCurrency(displayAmount(f.customs))}</p>
                                      <p>④-3 海外配送費＝{formatCurrency(displayAmount(f.overseasShipping))}</p>
                                      <p>④-4 <strong>フィルム代合計</strong>＝{formatCurrency(smallWidthManufacturerSalePriceYen.toString(), 2)}＋{formatCurrency(displayAmount(f.customs))}＋{formatCurrency(displayAmount(f.overseasShipping))}＝{formatCurrency(displayAmount(f.filmTotal))}。銅版費は別計上します。</p>
                                    </>
                                  ) : (
                                    <>
                                      <p>④ <strong>フィルム代＝製造者販売価格＋通関料＋海外配送費</strong>＝{formatCurrency(displayAmount(D(f.filmTotal).minus(f.customs).minus(f.overseasShipping).toString()))}＋{formatCurrency(displayAmount(f.customs))}＋{formatCurrency(displayAmount(f.overseasShipping))}＝{formatCurrency(displayAmount(f.filmTotal))}。銅版費は色数×銅版幅×外径で別計上します。</p>
                                      <p>⑤ 製造マージン＝フィルム製造原価 {formatCurrency(displayAmount((resultShown.gravure?.filmCostYen ?? "0").toString()))} × {formatNumber(Number(normalizedGravureParameters.manufacturerMarginRate) * 100, 1)}%＝{formatCurrency(displayAmount(resultShown.gravure?.manufacturerMarginCostYen ?? "0"))}。通関料＝製造マージン込製造者販売価格 {formatCurrency(displayAmount(resultShown.gravure?.customsBaseCostYen ?? "0"))} × {formatNumber(Number(normalizedGravureParameters.customsRate) * 100, 1)}%＝{formatCurrency(displayAmount(resultShown.gravure?.customsCostYen ?? "0"))} です。</p>
                                    </>
                                  )}
                                  <p>⑦ 海外配送はロスを含めず、納品可能長基準で計算します。ceil(納品可能長 {formatNumber(f.effectiveLengthM)}m ÷ {formatNumber(normalizedGravureParameters.overseasShippingUnitM)}m)×{formatCurrency(displayAmount(normalizedGravureParameters.overseasShippingPerTripYen))}＝{formatNumber(f.shippingTrips)}回×{formatCurrency(displayAmount(normalizedGravureParameters.overseasShippingPerTripYen))}＝{formatCurrency(displayAmount(f.overseasShipping))}。この金額は上記のフィルムm単価に含めて表示します。</p>
                                  <p>⑥ 現在入力の稼働率は {formatNumber(Number(resultShown.gravure ? D(resultShown.film.requiredLengthM).div(f.effectiveLengthM).times(100) : 0), 1)}% です。80%未満では前パターンの推奨数量を表示します。</p>
                                </>
                              )
                            ) : (
                              <>
                                <p>① 必要な生産長さは合計 {formatNumber(f.requiredLengthM)}m です。計算式は「発注枚数 ÷ (1−ロス率) × ピッチ × 連結数 ÷ 1000 ÷ 生産列数」です。</p>
                                <p>② SKUごとに 100m単位へ切り上げます。切り上げ後の合計は {formatNumber(String(sumRounded))}m です。</p>
                                <p>③ 最低発注ルールを適用します。各SKUは {formatNumber(parameters.digitalFilmMinSkuM)}m 以上、合計は {formatNumber(parameters.digitalFilmMinTotalM)}m 以上のため、発注長さは {formatNumber(f.orderLengthM)}m{Number(f.orderLengthM) > sumRounded ? " になります（最低値を満たすまで切り上げました）" : " です（切り上げ後の長さがそのまま使えます）"}。</p>
                                <p>④ フィルムのロス {formatNumber(f.lossM)}m を差し引きます。ロスは{f.skuCosts.some((sku) => sku.multiplier === 2) ? "生産検討長さ（発注×2倍）" : "発注長さ"}の {formatNumber(Number(parameters.lossRate) * 100, 3)}% で、最低 {formatNumber(parameters.lossMinM)}m を保証します。差し引いたあとの有効長は {formatNumber(f.effectiveLengthM)}m です。</p>
                                <p>⑤ 参考として、有効なフィルム長から作れる枚数は {formatNumber(f.actualQuantity)}枚 です。計算は「有効 {formatNumber(f.effectiveLengthM)}m × 1000 ÷ ピッチ(mm) × 列数 ÷ 連結数」で、価格計算は500枚単位の {formatNumber(f.pricingQuantity)}枚 を使います。</p>
                              </>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </details>
                  {resultPrintingMethod === "gravure" ? (
                    <details className="cost-block" data-testid="cost-copper">
                      <summary><h3>③-2 新規銅版費</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.copperPlate))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.copperPlate))} /枚）</small></span></summary>
                      <table className="table breakdown-table">
                        <thead><tr><th scope="col">項目</th><th scope="col">計算</th><th scope="col">金額</th></tr></thead>
                        <tbody>
	                          <tr>
	                            <td>新規銅版</td>
	                            <td>
	                              {resultShown.sasche
	                                ? `${formatNumber(resultShown.sasche.colorCount)}色分を別計上`
                                : `色数 × MAX(¥32,000, ((原反幅+${formatNumber(normalizedGravureParameters.copperPlateWidthExtraMm)}mm)÷10)cm × ¥${formatNumber(normalizedGravureParameters.newCopperPlateUnitPriceYen)} × ${formatNumber(D(normalizedGravureParameters.copperPlateMinimumDiameterMm).div(10).toString())}cm)`}
	                            </td>
	                            <td data-testid="copper-plate-amount">{formatCurrency(displayAmount(resultShown.costComponents.copperPlate), 0)}</td>
	                          </tr>
                        </tbody>
                      </table>
	                      <p className="chain">
	                      {resultShown.sasche
	                          ? "銅版費はSKUごとの色数に応じて別計上します。版費はロット固定費として全発注数量に配賦します。"
	                          : "常に新規銅版を作成する前提です。計算額が¥32,000未満の場合は¥32,000を適用し、小数は切り上げて整数円にします。版費はロット固定費として全発注数量に配賦します。"}
	                      </p>
                    </details>
                  ) : null}
                  <details className="cost-block" data-testid="cost-bulk">
                    <summary><h3>④ バルク費用（液体材料）</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.bulk))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.bulk))} /枚）</small></span></summary>
                    <table className="table breakdown-table">
                      <thead><tr><th scope="col">項目</th><th scope="col">単価</th><th scope="col">数量</th><th scope="col">金額</th></tr></thead>
                      <tbody>
                        <tr><td>充填分（SKUごとの充填量を合計し、ロス{formatNumber(Number(parameters.bulkLossRate) * 100, 3)}%を含みます・{formatNumber(resultShown.chamberCount)}室）</td><td>{formatCurrency(displayAmount(form.bulkPrice))} /g</td><td>{formatNumber(bulkFillMlOf(resultShown).toString())} g</td><td>{formatCurrency(displayAmount(bulkFillMlOf(resultShown).times(form.bulkPrice).toString()))}</td></tr>
                        <tr><td>初期投入（{form.method === "hopper" ? "ホッパ" : "加圧"}）</td><td>{formatCurrency(displayAmount(form.bulkPrice))} /g</td><td>{formatNumber(resultShown.initialChargeMl)} g</td><td>{formatCurrency(displayAmount(D(resultShown.initialChargeMl).times(form.bulkPrice).toString()))}</td></tr>
                        <tr><td>テスト充填</td><td>{formatCurrency(displayAmount(form.bulkPrice))} /g</td><td data-testid="test-fill">{formatNumber(resultShown.testFillMl)} g</td><td>{formatCurrency(displayAmount(D(resultShown.testFillMl).times(form.bulkPrice).toString()))}</td></tr>
                        <tr><td>使用量合計</td><td>—</td><td data-testid="bulk-usage">{formatNumber(resultShown.bulkUsageMl)} g</td><td>{formatCurrency(displayAmount(resultShown.costComponents.bulk))}</td></tr>
                      </tbody>
                    </table>
                  </details>
                  <details className="cost-block" data-testid="cost-custom">
                    <summary><h3>⑤ カスタム費用</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.custom))}</span></summary>
                    <p className="chain">カスタム区分（自由なサイズ）を選択したときは、ロット1回あたり {formatCurrency(displayAmount(parameters.customPouchCharge))} を加算します。標準サイズの場合は ¥0 です。</p>
                  </details>
                  <details className="cost-block" data-testid="cost-setup">
                    <summary><h3>⑥ セットアップ費用</h3><span className="subtotal">{formatCurrency(displayAmount(resultShown.costComponents.setup))}<small>（{formatCurrency(displayAmount(resultShown.costPerPieceComponents.setup))} /枚）</small></span></summary>
                    <table className="table breakdown-table">
                      <thead><tr><th scope="col">項目</th><th scope="col">単価</th><th scope="col">数量</th><th scope="col">金額</th></tr></thead>
                      <tbody>
                        <tr><td>セットアップ</td><td data-testid="setup-cost-unit">{formatCurrency(displayAmount(form.setupCost))} /個</td><td data-testid="setup-cost-quantity">{formatNumber(form.setupQuantity)} 個</td><td data-testid="setup-cost-amount">{formatCurrency(displayAmount(resultShown.costComponents.setup))}</td></tr>
                      </tbody>
                    </table>
                    <p className="chain">セットアップ費用＝費用 (円/個) × 数 (個)。総原価と見積候補に含まれます。</p>
                  </details>
                </div>
                {resultShown.film.skuCosts.length > 1 ? (
                  <table className="table"><caption className="help">SKU別フィルム発注内訳</caption><thead><tr><th scope="col">SKU / 製品名</th><th scope="col">発注枚数</th><th scope="col">充填量</th><th scope="col">色数</th><th scope="col">生産</th><th scope="col">必要</th><th scope="col">発注</th><th scope="col">フィルム費</th></tr></thead><tbody>
                    {resultShown.film.skuCosts.map((sku, index) => <tr key={index}><td>{sku.skuCode}<br /><span className="help">{(form.skus[index]?.bulkName || form.skus[index]?.name || sku.name).trim()}</span></td><td>{sku.quantity ? `${formatNumber(sku.quantity)} 枚` : "-"}</td><td>{sku.fillMlPerChamber ? `${formatNumber(sku.fillMlPerChamber)}g（比重1）` : "-"}</td><td>{sku.colorCount || sku.colorCount === "0" ? `${formatNumber(sku.colorCount)}色` : "-"}</td><td>{sku.webWidthMm ? `${sku.webWidthMm}mm×${sku.multiplier}` : "-"}</td><td>{formatNumber(sku.requiredLengthM)}m</td><td>{formatNumber(sku.orderLengthM)}m</td><td>{formatCurrency(displayAmount(sku.filmCost))}</td></tr>)}
                  </tbody></table>
                ) : null}
                <p className="help">検算差額：{formatCurrency(resultShown.audit.componentReconciliationDifference)}（内訳合計と総原価の整合確認）</p>
                {resultShown.film.orderAdjustment !== "none" ? (
                  <p className="warning" role="status">
                    {resultShown.film.orderAdjustment === "minimum_sku_allocation"
                      ? "生産必要長が供給最低値未満のため、各SKUを最低発注長へ自動補正しました。"
                      : "合計供給最低値未満のため、最低発注長になるよう自動配分しました。"}
                  </p>
                ) : null}
                <table className="table"><caption className="help">目標利益率別 販売単価・売上・利益（見積ライン基準）</caption><thead><tr><th scope="col">目標利益率</th><th scope="col">販売単価</th><th scope="col">売上計</th><th scope="col">利益額</th></tr></thead><tbody>{resultShown.sellingPrices.map((p) => {
                  const quote = quotationPreviewsByMargin.get(p.margin);
                  if (!quote) return null;
                  return (
                    <tr key={p.margin} className={Number(p.margin) === Number(effectiveMargin) ? "selected-margin" : undefined}>
                      <td>{formatNumber(D(p.margin).times(100).toString(), 2)}%{Number(p.margin) === Number(effectiveMargin) ? "（適用中）" : ""}</td>
                      <td>{formatCurrency(displayAmount(quote.display.pricePerPiece))}</td>
                      <td>{formatCurrency(displayAmount(quote.subtotal.toString()))}</td>
                      <td>{formatCurrency(displayAmount(quote.subtotal.minus(resultShown.costTotal).toString()))}</td>
                    </tr>
                  );
                })}</tbody></table>
                <details className="formula-panel" data-testid="calculation-formula">
                  <summary>計算のしくみを表示</summary>
                  <div className="formula-group">
                    <h4>すべての費用に共通する値</h4>
                    <table className="table formula-vars"><tbody>
                      <tr><th scope="row">発注枚数</th><td>{resultShown ? formatNumber(resultShown.quantity) : formatNumber(form.quantity)} 枚</td><td>連結したあとのパウチ1個を「1枚」として数えた発注数です。</td></tr>
                      <tr><th scope="row">連結形式</th><td>{form.connected} 連</td><td>パウチ1個の中にある室（区画）の数です。室数は「発注枚数 × 連結数」で計算します。</td></tr>
                      <tr><th scope="row">充填量</th><td>SKU別設定（平均 {resultShown ? formatNumber(resultShown.fillMlPerChamber) : formatNumber(weightedAvgFill)} g/室・比重1）</td><td>1室に入れる液体材料の量です。SKUごとに変えられます。使用量の計算には、発注枚数で重みづけした平均値を使います。</td></tr>
                      <tr><th scope="row">充填列数</th><td>{form.lanes} 列</td><td>1回に同時に充填できる列の数です。試験充填の量を計算するときにも使います。</td></tr>
                      <tr><th scope="row">テスト充填回数</th><td>{formatNumber(parameters.fillTestRuns)} 回</td><td>ロットを始める前に行う試験充填の回数です。実際の生産枚数には数えません。</td></tr>
                      <tr><th scope="row">初期投入量</th><td>{form.method === "hopper" ? formatNumber(parameters.hopperInitialChargeMl) : formatNumber(parameters.pressureInitialChargeMl)} g（比重1）</td><td>{form.method === "hopper" ? "ホッパ充填のラインに、生産前に投入しておく液体の量です。" : "加圧充填のラインに、生産前に投入しておく液体の量です。"}</td></tr>
                      <tr><th scope="row">バルクロス率</th><td>{formatNumber(Number(parameters.bulkLossRate) * 100, 3)}%</td><td>充填作業で出る液体材料のロスの割合です。</td></tr>
                      <tr><th scope="row">バルク単価</th><td>{formatCurrency(displayAmount(form.bulkPrice))} /g</td><td>液体材料1gあたりの仕入れ価格です。</td></tr>
                    </tbody></table>
                    <p>室数＝発注枚数×{form.connected}</p>
                    <p>テスト充填＝{formatNumber(parameters.fillTestRuns)}回×{form.lanes}列×平均充填量{formatNumber(weightedAvgFill)}g（比重1で換算）</p>
                    <p>バルク使用量＝（すべてのSKUの充填分を合計）×(1＋{formatNumber(Number(parameters.bulkLossRate) * 100, 3)}%)＋初期投入量＋試験充填量。1SKUの充填分は「発注枚数×{form.connected}室×そのSKUの充填量」で計算します。</p>
                  </div>
                  <div className="formula-group">
                    <h4>加工費（人件費・機械）と販売価格</h4>
                    <table className="table formula-vars"><tbody>
                      <tr><th scope="row">人件費</th><td>{formatCurrency(displayAmount(parameters.laborPerHour))} /時間</td><td>生産と検品の両方にかかる人件費の単価です。それぞれの工程にかかる時間に応じて、1枚あたりに割り当てます。</td></tr>
                      <tr><th scope="row">機械チャージ</th><td>{formatCurrency(displayAmount(parameters.machineChargePerHour))} /時間</td><td>充填機を1時間動かすための単価です。年間の減価償却費と電気代を年間稼働時間で割って計算します。生産時間に応じた1枚あたりの費用と、段取り・清掃時間の固定費の両方に使います。</td></tr>
                      <tr><th scope="row">生産速度</th><td>{formatNumber(effectiveParameters.productionSpeedPerMinute)} 枚/分（1連基準・時給換算 {formatNumber(Number(effectiveParameters.productionSpeedPerMinute) * 60)} 枚/h）</td><td>1分あたりに作れる1連パウチの枚数です。充填量基準の初期値は、1〜2g=120、3〜4g=100、4.1g以上=80です。マウスウォッシュ用 40×145 は60です。手動入力でいつでも上書きできます。</td></tr>
                      <tr><th scope="row">稼働生産数</th><td>{resultShown ? formatNumber(resultShown.productionRunQuantity) : "-"} 枚</td><td>「発注枚数 ÷ (1−ロス率)」で計算します。ロス分のパウチも実際には機械へ流すため、生産時間はこの数で計算します。</td></tr>
                      <tr><th scope="row">実効生産速度</th><td>{resultShown ? `${formatNumber(Number(resultShown.effectiveProductionSpeed) / 60)} 枚/分（${formatNumber(resultShown.effectiveProductionSpeed)} 枚/h）` : "-"}</td><td>「基準速度×60×連結別係数」で計算します（1連=×1／2連=×1/2／3連・4連=×1/4）。機械は3列でも4列でも1回に1個の製品しか作れないため、3連と4連の実効速度は同じです。</td></tr>
                      <tr><th scope="row">検品速度</th><td>{formatNumber(parameters.inspectionSpeed)} 枚/h</td><td>検品にかかる人件費を1枚あたりに割り当てるときの分母です。</td></tr>
                      <tr><th scope="row">段取り・清掃時間</th><td>{formatNumber(parameters.setupTime)}h ＋ {formatNumber(parameters.cleanupTime)}h</td><td>ロット開始前の準備と、終了後の清掃にかかる時間です。発注数量に関係なく、ロットごとに固定で発生します。</td></tr>
                      <tr><th scope="row">カスタム費用</th><td>{formatCurrency(displayAmount(parameters.customPouchCharge))}</td><td>カスタム区分を選択したときに、ロット1回だけ加算する費用です。</td></tr>
                      {resultPrintingMethod === "gravure" ? (
                        <tr><th scope="row">供給価格調整率</th><td>{formatNumber(Number(parameters.sellerProfitRate) * 100, 1)}%</td><td>グラビアの製造者販売価格に反映します。デジタル単価は調整済みのため追加しません。</td></tr>
                      ) : null}
                    </tbody></table>
                    <p>① 年間減価償却費＝設備取得価額÷耐用年数＝{formatCurrency(displayAmount(machineBreakdown.acquisitionCostYen))}÷{formatNumber(machineBreakdown.usefulLifeYears)}年＝{annualDepreciation ? formatCurrency(displayAmount(annualDepreciation.toString())) : "-"} /年（定額法・残存価額0）</p>
                    <p>② 年間電気代＝年間使用電力量×電力単価＝{formatNumber(machineBreakdown.annualElectricityKwh)}kWh×{formatNumber(machineBreakdown.electricityUnitPriceYen)}円/kWh＝{annualElectricity ? formatCurrency(displayAmount(annualElectricity.toString())) : "-"} /年（月{annualElectricity ? formatCurrency(displayAmount(annualElectricity.div(12).toString())) : "-"}）</p>
                    <p>機械チャージ＝(①＋②)÷年間稼働時間＝({annualDepreciation ? formatCurrency(displayAmount(annualDepreciation.toString())) : "-"}＋{annualElectricity ? formatCurrency(displayAmount(annualElectricity.toString())) : "-"})÷{formatNumber(machineBreakdown.annualOperatingHours)}h/年＝<strong>{formatCurrency(displayAmount(parameters.machineChargePerHour))} /時間</strong></p>
                    <p>初期値は「設備取得価額2,500万円・耐用年数7年・年間使用電力量10,800kWh×電力単価32円・年間稼働時間1,800時間」です。月額賃借料74,100円/月はこの計算には含めません。金額は「計算パラメータ調整＞加工・固定費＞機械チャージ内訳」で変更でき、変更すると機械チャージと原価へ自動的に反映されます。</p>
                    <p>生産時間＝稼働生産数÷実効速度＝{resultShown ? formatNumber(resultShown.productionRunQuantity) : "-"}枚÷{formatNumber(resultShown ? Number(resultShown.effectiveProductionSpeed) : 0)}枚/h＝{resultShown ? formatNumber(resultShown.productionHours) : "-"}h（検品時間＝稼働生産数{formatNumber(resultShown ? resultShown.productionRunQuantity : "-")}枚×{form.connected}連÷{formatNumber(parameters.inspectionSpeed)}枚/h＝{resultShown ? formatNumber(resultShown.inspectionHours) : "-"}h・1室ずつ検品）</p>
                    <p>変動加工費＝人件費×(生産時間＋検品時間)＋機械チャージ×生産時間＝{formatNumber(parameters.laborPerHour)}×({resultShown ? formatNumber(resultShown.productionHours) : "-"}＋{resultShown ? formatNumber(resultShown.inspectionHours) : "-"})h＋{formatNumber(parameters.machineChargePerHour)}×{resultShown ? formatNumber(resultShown.productionHours) : "-"}h</p>
                    <p>ロット固定＝({formatNumber(parameters.setupTime)}＋{formatNumber(parameters.cleanupTime)})h×({formatNumber(parameters.laborPerHour)}＋{formatNumber(parameters.machineChargePerHour)})円/h</p>
                    <p>カスタム費用＝{form.custom ? formatCurrency(displayAmount(parameters.customPouchCharge)) : "0"}（カスタム区分時のみ）</p>
                    <p>総原価＝フィルム＋バルク＋変動加工＋ロット固定＋カスタム＋銅版</p>
                    <p>参考販売単価（原価シミュレーター表）＝総原価/枚÷(1−利益率)</p>
                    <p>見積書単価＝デジタルの充填・加工は「1連基準の加工原価×連結室数×(1＋連結加算率)」÷(1−利益率)（連結加算率：2連20%・3連/4連80%）。グラビアは①加工費＋②段取り・清掃費＋③フィルムの原価合計÷(1−利益率)を目標額とし、2連・3連/4連はその上に「①+②原価÷(1−利益率)×連結加算率」を充填・加工へ上乗せします。バルクは当社販売時のみ「バルク原価×1.4」を別ラインで表示（客給時は非表示）、銅版費は「新規銅版費合計×1.10÷色数」を色単価にします（上限なし）。カスタム費用は原価×1.10です（目標利益率は販売価格基準）</p>
                  </div>
                  <div className="formula-group">
                    <h4>フィルム費用</h4>
                    {resultPrintingMethod === "gravure" ? (
                      <>
                        <table className="table formula-vars"><tbody>
                          <tr><th scope="row">原反幅</th><td>{formatNumber(resultShown.sasche?.matchedWidthMm ?? resultShown.gravure?.materialWidthMm ?? effectiveSize.webWidthMm)} mm</td><td>選択した調達候補の実幅です。</td></tr>
                          <tr><th scope="row">適用販売m単価</th><td>{formatCurrency(displayAmount(resultShown.film.unitPrice), 2)} /m</td><td>確定したフィルム費用合計を出荷・製作長で割って算出します。</td></tr>
                          <tr><th scope="row">発注パターン</th><td>{formatNumber(resultShown.orderPatternCount ?? 1)} 回</td><td>{resultShown.sasche ? "国内Y調達はSKUごとに独立発注します。" : "韓国輸入は納品パターンを切り上げて発注します。"}</td></tr>
                          <tr><th scope="row">ピッチ</th><td>{formatNumber(D(effectiveSize.lengthMm).plus(effectiveSize.pitchAddMm).toString())} mm</td><td>製品長さ＋ピッチ加算です。</td></tr>
                        </tbody></table>
                        <p>必要納品長さ＝発注枚数÷(1−{formatNumber(Number(parameters.lossRate) * 100, 3)}%)×ピッチ÷1000÷{effectiveSize.lanes}列</p>
                        <p>フィルム総額＝{formatCurrency(displayAmount(resultShown.film.filmTotal))}（銅版費は別計上）</p>
                      </>
                    ) : (
                      <>
                        <table className="table formula-vars"><tbody>
                          <tr><th scope="row">原反幅</th><td>{effectiveSize.webWidthMm} mm</td><td>{form.custom ? "カスタムの左右幅から、1列あたりのフィルム原反幅を自動で求めます。" : "サイズマスタに登録された確定値です。"}</td></tr>
                          <tr><th scope="row">価格帯</th><td>{effectiveSize.priceBand === "lte570" ? "570mm以下" : "571〜740mm"}</td><td>原反幅で判定します。単価は「計算パラメータ調整＞価格帯別フィルム単価」で確認・変更できます。</td></tr>
                          <tr><th scope="row">適用m単価</th><td>{formatCurrency(displayAmount(resultShown.film.unitPrice))} /m</td><td>発注長さ（500m・1000m・1500mの帯）と価格帯から決まります。SKU混在時は加重平均になる場合があります。</td></tr>
                          <tr><th scope="row">ピッチ加算</th><td>{formatNumber(effectiveSize.pitchAddMm)} mm</td><td>製品の長さに加えるシールや運送のための余白です。ピッチ＝製品長さ＋ピッチ加算です。</td></tr>
                          <tr><th scope="row">生産列数</th><td>{effectiveSize.lanes} 列</td><td>フィルム原反を何列並べて生産するかを表します。サイズマスタに登録された確定値です。</td></tr>
                          <tr><th scope="row">フィルムロス率</th><td>{formatNumber(Number(parameters.lossRate) * 100, 3)}%</td><td>印刷や搬送で出るフィルムロスの割合です。発注長さに対して計算します。</td></tr>
                          <tr><th scope="row">最小ロス</th><td>{formatNumber(parameters.lossMinM)} m</td><td>ロス率によらず、必ず確保する最低のロス長です。</td></tr>
                          <tr><th scope="row">SKU最低発注</th><td>各SKU≥{formatNumber(parameters.digitalFilmMinSkuM)}m／合計≥{formatNumber(parameters.digitalFilmMinTotalM)}m</td><td>この長さに満たない場合は、最低発注長へ自動的に修正します。</td></tr>
                          <tr><th scope="row">国内・海外配送</th><td>{formatCurrency(displayAmount(parameters.domesticShippingPerTrip))} ＋ {formatCurrency(displayAmount(parameters.overseasShippingPerTrip))} /回</td><td>配送単位（{shippingUnitLabel(effectiveSize.webWidthMm, parameters)}m/回）ごとに回数を切り上げて、費用に含めます。</td></tr>
                          <tr><th scope="row">通関料</th><td>{formatCurrency(displayAmount(parameters.customsPerTrip))} /回</td><td>フィルム費が{formatCurrency(displayAmount(parameters.customsThreshold))}を超える場合は、回数に関係なく一括{formatCurrency(displayAmount(parameters.customsHighCharge))}を適用します。</td></tr>
                        </tbody></table>
                        <p>必要生産長さ＝発注枚数÷(1−{formatNumber(Number(parameters.lossRate) * 100, 3)}%)×({form.lengthMm}＋{formatNumber(effectiveSize.pitchAddMm)}mm)÷1000÷{Math.max(1, Math.floor(effectiveSize.lanes / Math.max(1, Number(form.connected))))}個（1ピッチあたり⌊{effectiveSize.lanes}列÷{form.connected}連⌋）</p>
                        <p>SKU別必要長さ＝各SKUの発注枚数÷(1−{formatNumber(Number(parameters.lossRate) * 100, 3)}%)×ピッチ÷1000÷{Math.max(1, Math.floor(effectiveSize.lanes / Math.max(1, Number(form.connected))))}個。SKU別に100m切上げ、各SKU≥{formatNumber(parameters.digitalFilmMinSkuM)}m・合計≥{formatNumber(parameters.digitalFilmMinTotalM)}m</p>
                        <p>SKU別フィルム費＝発注長さ×対応価格帯のm単価</p>
                        <p>配送回数＝ceil(発注長さ合計×{effectiveSize.prodMultiplier}÷{shippingUnitLabel(effectiveSize.webWidthMm, parameters)}m)</p>
                        <p>フィルム総額＝SKUフィルム費合計＋国内配送＋海外配送＋通関料</p>
                      </>
                    )}
                  </div>
                  <p className="help">表示は小数第2位に切り上げ、内部計算はDecimal精度を維持します。</p>
                </details>
              </>
            )}
          </section>
          <section className="panel" aria-labelledby="validation-title">
            <h2 id="validation-title">検証・出力プレビュー</h2>
            <div className="quote-sheet provisional-quote">
              <h3>お見積書（プレビュー）</h3>
              <p className="help">宛先・発行日・有効期限はSeven書式確定後に設定します。</p>
              {selectedShortageReference ? (
                <p className="quote-gate" role="alert" data-testid="shortage-quote-reference-warning">
                  数量調整プラン中です。左側発注数量とこの予告票は {formatNumber(resultShown?.quantity ?? form.quantity)} 枚基準です。元の数量が必要な場合は「元の数量へ戻る」を使用してください。
                </p>
              ) : null}
              <dl className={staleResult ? "stale-result" : undefined}>
                <div>
                  <dt>品名</dt><dd>パウチ製品</dd>
                </div>
                <div><dt>数量</dt><dd>{formatNumber(resultShown?.quantity ?? form.quantity)} 枚</dd></div>
                <div><dt>目標利益率（価格計算用）</dt><dd>{marginValid ? `${formatNumber(D(effectiveMargin).times(100).toString(), 2)}%` : "-"}</dd></div>
                {quotationPreview?.gravureMargin ? (
                  <div data-testid="gravure-base-margin"><dt>①加工費＋②段取り・清掃費＋③フィルムの実利益率</dt><dd>{`${formatNumber(quotationPreview.gravureMargin.actualMargin.times(100).toDecimalPlaces(3).toString(), 3)}%`}<span className="help">（原価 {formatCurrency(quotationPreview.gravureMargin.baseCostTotal.toString(), 1)} ／ 販売 {formatCurrency(quotationPreview.gravureMargin.salesTotal.toString(), 0)}。{quotationPreview.gravureMargin.connectedSurchargeRate.gt(0)
                    ? `目標額に連結加算 +${quotationPreview.gravureMargin.connectedSurchargeRate.times(100).toString()}%（${formatCurrency(quotationPreview.gravureMargin.connectedSurchargeSales.toString(), 0)}）を上乗せ`
                    : "目標以上・目標＋0.1%p以内に調整"}）</span></dd></div>
                ) : null}
                <div><dt>見積上の実利益率（税抜・全項目）</dt><dd>{actualMarginPercent ? `${formatNumber(actualMarginPercent.toString(), 2)}%` : "-"}</dd></div>
                <div>
                  <dt>販売単価</dt>
                  <dd>
                    {quotationPreview ? (
                      <>
                        <div>
                          <div>パウチ単価（バルク・セットアップ・金型・銅版除く）：{formatCurrency(quotationPreview.display.pouchPricePerPiece, 2)}</div>
                          <div>総費用込単価：{formatCurrency(quotationPreview.display.pricePerPiece, 2)}</div>
                          <span className="help">（参考費用 {formatCurrency(quotationPreview.totalCostPerPiece.toString(), 2)} /枚）</span>
                        </div>
                      </>
                    ) : "-"}
                  </dd>
                </div>
              </dl>
              {quotationPreview && resultShown ? (
                <p className="help" data-testid="connected-filling-surcharge">
                  {resultPrintingMethod === "gravure"
                    ? <>充填・加工単価（バルク除く）：①加工費＋②段取り・清掃費の原価 {formatCurrency((quotationPreview.gravureMargin?.processingCostTotal ?? D(0)).div(resultShown.quantity).toString(), 2)} /枚{resultShown.connectedChambers > 1 ? ` × (1＋連結加算 ${formatNumber(Number(resultShown.connectedFillingSurchargeRate) * 100, 0)}%)` : ""} ÷ (1−目標利益率) ＝ 配分前 {formatCurrency(quotationPreview.fillingSellingUnit.toString(), 2)} /枚。</>
                    : <>充填・加工単価（バルク除く）：1連基準加工原価 {formatCurrency(resultShown.singleConnectedProcessingCostPerPiece, 2)} /枚 × {form.connected}連（室数）に連結加算 {formatNumber(Number(resultShown.connectedFillingSurchargeRate) * 100, 0)}% を反映し、÷ (1−目標利益率) ＝ 配分前 {formatCurrency(quotationPreview.fillingSellingUnit.toString(), 2)} /枚。</>}{D(resultShown.costPerPieceComponents.bulk).gt(0) ? `バルクは別ライン：使用量 ${formatNumber(quotationPreview.bulkUsage.toString())}g × 原価 ＝ ${formatCurrency(resultShown.bulkCost)}円、これに1.4を乗じて表示単価 ${formatCurrency(quotationPreview.display.bulkUnit, 1)}円/g` : "バルク単価が0円（貴社支給）のためバルクラインは表示しません"}。{resultPrintingMethod === "digital" ? "デジタルはフィルムm単価（380〜480円/mの帯）を先に確定し、充填・加工とフィルムの目標合計の残額を充填・加工へ配分します" : "グラビアは①加工費＋②段取り・清掃費＋③フィルムの原価合計 ÷ (1−目標利益率) を目標額とし、フィルムm単価を基本100〜200円/mの帯（原価未満にはしません）・0.1円刻みに収め、残りを充填・加工へ配分します。実利益率は目標以上・目標＋0.1%p以内になるよう単価の組み合わせを選びます。銅版・カスタムは原価に10%加算（上限なし）で別計算します"}。適用単価 {formatCurrency(quotationPreview.display.fillingUnit, 1)} /枚（小数第1位へ切り上げ）。実利益率は（税抜見積額−総原価）÷ 税抜見積額です。
                </p>
              ) : null}
              <div className="quote-total"><span>参考税抜金額</span><span data-testid="customer-total">{quotationPreview ? formatCurrency(quotationPreview.subtotal.toString(), 0) : "-"}</span></div>
              <div className="field target-margin-preview">
                <span id="margin-label">目標利益率</span>
                <div className="radio-cards" role="radiogroup" aria-labelledby="margin-label">
                  {marginOptions.map((margin) => (
                    <label key={margin}>
                      <input type="radio" name="target-margin" aria-label={`利益率 ${formatNumber(Number(margin) * 100, 0)}%`} checked={marginSelection.option === margin} onChange={() => setMarginSelection({ option: margin })} />
                      {formatNumber(Number(margin) * 100, 0)}%
                    </label>
                  ))}
                  <label>
                    <input type="radio" name="target-margin" aria-label="利益率 カスタム" checked={marginSelection.option === "custom"} onChange={() => setMarginSelection({ option: "custom" })} />
                    カスタム
                  </label>
                </div>
                {marginSelection.option === "custom" ? (
                  <Field label="カスタム利益率 (%)" htmlFor="custom-margin">
                    <input
                      id="custom-margin"
                      inputMode="decimal"
                      value={marginSelection.customPercent}
                      aria-invalid={!marginValid}
                      onChange={(event) => setMarginSelection({ customPercent: event.target.value })}
                    />
                  </Field>
                ) : null}
              </div>
            </div>
            <div className="primary-action-stack">
	              <button
	                className={`button${staleResult ? " needs-recalc" : ""}`}
	                type="submit"
	                data-testid="calculate-desktop"
	                data-state={staleResult ? "needs-recalc" : "current"}
	                disabled={blocker || pending || !kMasterReady}
	              >
			                {calculateLabel}
	              </button>
                {resultShown ? (
                  <button
                    className="button secondary"
                    type="button"
                    data-testid="simulator-print-pdf"
                    onClick={() => window.print()}
                  >
                    A4出力（UIそのまま）
                  </button>
                ) : null}
	              {resultShown ? (
	                <Link className="button secondary" href="/checklists/current" data-testid="current-checklist-link">
                  計算確認チェックリスト（保存前）
                </Link>
              ) : null}
            </div>
            <div className="action-note"><strong>サーバー計算済み</strong>は参照計算を意味し、見積確定ではありません。</div>
          </section>
          <div className="mobile-actions" data-testid="mobile-actions">
	            <button
	              className={`button${staleResult ? " needs-recalc" : ""}`}
	              type="submit"
	              data-state={staleResult ? "needs-recalc" : "current"}
	              disabled={blocker || pending || !kMasterReady}
	            >
		              {calculateLabel}
	            </button>
	            {resultShown ? (
	              <button
	                className="button secondary"
	                type="button"
	                data-testid="simulator-print-pdf-mobile"
	                onClick={() => window.print()}
	              >
                A4出力（UIそのまま）
	              </button>
	            ) : null}
	            {resultShown ? (
              <Link className="button secondary" href="/checklists/current" data-testid="current-checklist-link-mobile">
                計算確認チェックリスト（保存前）
              </Link>
            ) : null}
          </div>
        </form>
      </div>
      {serverResult && !staleResult && recommendationModalOpen ? (
        <RecommendationModal
          serverResult={serverResult}
          fulfillingCandidates={visibleFulfillingRecommendationCandidates}
          inputBasisEquivalent={inputBasisEquivalentCandidate}
          shortageCandidates={shortageRecommendationCandidates}
          nearTargetShortageCandidates={nearTargetShortageCandidates}
          shortagePlansVisible={shortagePlansVisible}
          onToggleShortagePlans={() => setShortagePlansOpen((open) => !open)}
          onSelect={(candidate) => void selectCandidate(candidate)}
          onRestore={clearCandidate}
          onClose={() => setRecommendationModalOpen(false)}
          selecting={selecting}
          selectionError={selectionError}
          inputBasisSelection={isInputBasisSelection}
          inputBasis={{
            routeText: originalRouteText,
            colorText: originalColorText,
            webWidthMm: originalWebWidthMm,
            multiplier: originalMultiplier,
            filmComposition: originalFilmComposition,
            requiredLengthM: originalRequiredLengthM,
            orderLengthM: originalOrderLengthM,
            surplusLengthM: originalSurplusLengthM,
            orderReason: originalOrderReason,
          }}
        />
      ) : null}
    </main>
  );

}

function bulkFillMlOf(result: CostResult) { return D(result.bulkUsageMl).minus(result.initialChargeMl).minus(result.testFillMl); }
function redistributeSkuQuantities(total: string, count: number): string[] {
  const totalNumber = Number(total);
  if (!Number.isInteger(totalNumber) || totalNumber <= 0 || count <= 0) return [];
  const base = Math.floor(totalNumber / count);
  const remainder = totalNumber - base * count;
  return Array.from({ length: count }, (_, index) => String(base + (index < remainder ? 1 : 0)));
}

interface SkuEntry {
  name: string;
  bulkName: string;
  bulkUnitPrice: string;
  quantity: string;
  fillMl: string;
  colorCount: string;
  chamberNames: string[];
}
type ChecklistSkuContext = Pick<SkuEntry, "name" | "quantity" | "fillMl" | "colorCount"> & {
  requiredLengthM?: string;
  orderLengthM?: string;
};

function redistributeSkus(skus: SkuEntry[], total: string): SkuEntry[] {
  const quantities = redistributeSkuQuantities(total, skus.length);
  if (quantities.length === 0) return skus;
  return skus.map((sku, index) => ({ ...sku, quantity: quantities[index] }));
}

function resizeSkus(form: {
  skus: SkuEntry[];
  quantity: string;
  bulkPrice: string;
  chambers: { name: string; fill: string; price: string }[];
}, count: number): SkuEntry[] {
  if (count <= 0) return [];
  const quantities = redistributeSkuQuantities(form.quantity, count);
  const template = form.skus[0];
  return Array.from({ length: count }, (_, index) => form.skus[index] ?? {
    name: "",
    bulkName: template?.bulkName || `充填物${index + 1}`,
    bulkUnitPrice: template?.bulkUnitPrice ?? form.bulkPrice,
    quantity: quantities[index] ?? template?.quantity ?? "",
    fillMl: template?.fillMl ?? "3",
    colorCount: template?.colorCount ?? "4",
    chamberNames: Array.from({ length: form.chambers.length }, (_, roomIndex) => template?.chamberNames[roomIndex] ?? form.chambers[roomIndex]?.name ?? ""),
  }).map((sku, index2) => ({ ...sku, quantity: quantities[index2] ?? sku.quantity }));
}
function isNumericInput(value: string) { return typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)); }
function normalizeGravureParameters(value?: Partial<GravureRollParameters> | null): GravureRollParameters {
  const defaults = defaultGravureRollParameters();
  return (Object.keys(defaults) as (keyof GravureRollParameters)[]).reduce<GravureRollParameters>((normalized, key) => {
    const candidate = value?.[key];
    normalized[key] = typeof candidate === "string" ? candidate : defaults[key];
    return normalized;
  }, { ...defaults });
}
function machineBreakdownBasisValid(basis: Record<MachineBreakdownKey, string>) {
  return Object.entries(basis).every(([key, value]) => isNumericInput(value) && (key === "usefulLifeYears" || key === "annualOperatingHours" ? Number(value) > 0 : Number(value) >= 0));
}
function machineChargeFromBasisValues(basis: Record<MachineBreakdownKey, string>) {
  const annualDepreciation = D(basis.acquisitionCostYen).div(basis.usefulLifeYears);
  const annualElectricity = D(basis.annualElectricityKwh).times(basis.electricityUnitPriceYen);
  return annualDepreciation.plus(annualElectricity).div(basis.annualOperatingHours).toString();
}
function isPositiveDecimalInput(value: string) { return isNumericInput(value) && Number(value) > 0; }
function positiveDecimal(value: string) { return isPositiveDecimalInput(value); }
function isNonNegativeDecimalInput(value: string) { return isNumericInput(value) && Number(value) >= 0; }
function shippingUnitLabel(webWidthMm: number, parameters: CostParameters) { return shippingUnitForWidth(webWidthMm, parameters); }
function positiveParameters(parameters: CostParameters) {
  return positiveDecimal(parameters.lossRate) && Number(parameters.lossRate) < 1
    && positiveDecimal(parameters.lossMinM) && positiveDecimal(parameters.digitalFilmMinSkuM) && positiveDecimal(parameters.digitalFilmMinTotalM)
    && positiveDecimal(parameters.domesticShippingPerTrip) && positiveDecimal(parameters.overseasShippingPerTrip)
    && positiveDecimal(parameters.customsThreshold) && positiveDecimal(parameters.customsHighCharge) && positiveDecimal(parameters.customsPerTrip)
    && isNonNegativeDecimalInput(parameters.bulkLossRate) && Number(parameters.bulkLossRate) < 1 && positiveDecimal(parameters.fillTestRuns)
    && positiveDecimal(parameters.hopperInitialChargeMl) && positiveDecimal(parameters.pressureInitialChargeMl)
    && positiveDecimal(parameters.laborPerHour) && positiveDecimal(parameters.machineChargePerHour) && positiveDecimal(parameters.productionSpeedPerMinute) && positiveDecimal(parameters.inspectionSpeed)
    && positiveDecimal(parameters.setupTime) && positiveDecimal(parameters.cleanupTime) && positiveDecimal(parameters.customPouchCharge)
    && isNonNegativeDecimalInput(parameters.sellerProfitRate) && Number(parameters.sellerProfitRate) < 1
    && Object.values(parameters.filmUnitPrices).every((lengthPrices) => Object.values(lengthPrices).every(positiveDecimal));
}
function positiveGravureParameters(parameters: GravureRollParameters) {
  const nonNegative = (value: string) => isNumericInput(value) && Number(value) >= 0;
  const positive = (value: string) => isPositiveDecimalInput(value);
  return nonNegative(parameters.petUnitPriceYenPerKg)
    && nonNegative(parameters.alUnitPriceYenPerKg)
    && nonNegative(parameters.lldpeUnitPriceYenPerKg)
    && nonNegative(parameters.printingUnitPriceYenPerM)
    && nonNegative(parameters.laminationUnitPriceYenPerMWithAl)
    && nonNegative(parameters.laminationUnitPriceYenPerMWithoutAl)
    && nonNegative(parameters.newCopperPlateUnitPriceYen)
    && positive(parameters.copperPlateWidthExtraMm)
    && positive(parameters.copperPlateMinimumDiameterMm)
    && positive(parameters.deliverablePatternLengthM)
    && positive(parameters.productionPatternLengthM)
    && positive(parameters.overseasShippingUnitM)
    && nonNegative(parameters.overseasShippingPerTripYen)
    && nonNegative(parameters.manufacturerMarginRate) && Number(parameters.manufacturerMarginRate) < 1
    && nonNegative(parameters.customsRate)
    && positive(parameters.smallWidthThresholdMm)
    && positive(parameters.smallWidthOrderPatternLengthM)
    && positive(parameters.smallWidthProductionPatternLengthM)
    && nonNegative(parameters.smallWidthManufacturerUnitPriceKRWPerM)
    && positive(parameters.krwPer100Yen);
}
function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: React.ReactNode }) { return <div className="field"><label htmlFor={htmlFor}>{label}</label>{children}</div>; }
declare global { interface Window { dispatchDebugError?: (message: string) => void; } }
