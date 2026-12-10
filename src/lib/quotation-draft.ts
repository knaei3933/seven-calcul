import { D } from "./decimal";
import { CONNECTED_FILLING_SURCHARGE, defaultParameters, standardSizeMasterForSpec } from "./constants";
import type { CalculationInput, CostResult } from "./calculation";
import type { CostParameters } from "./types";
import type { GravureRollParameters } from "./gravure-roll";
import { activeMaterialWidthMm, buildPurchaseOrderSnapshot, type PurchaseContext, type PurchaseOrderSnapshot } from "./purchase-order";
import { buildCalculationChecklistSnapshot, type CalculationChecklistSnapshot } from "./calculation-checklist";
import type { SascheCandidate } from "./sasche-gravure";
import type { ReturnedPublicProjection } from "./gravure-price-store";
import { deriveCustomSizeMaster } from "./size-calculations";

export const QUOTATION_DRAFT_KEY = "pouch-quotation-draft-v1";

export const sevenChemical = {
  name: "株式会社セブン化学",
  englishName: "SEVEN CHEMICAL CO., LTD.",
  representative: "代表取締役社長 吾藤 靖",
  postalCode: "〒582-0017",
  address: "大阪府柏原市太平寺1丁目12番1号",
  telephone: "TEL 072-971-0726",
  fax: "FAX 072-971-5800",
  website: "https://7chemical.co.jp/",
} as const;

export interface QuotationDraft {
  productSummary: string;
  sizeSummary: string;
  quantity: string;
  targetMargin: string;
  fillingCostPerPiece: string;
  bulkCostPerPiece?: string;
  pricingFillingCostPerPiece?: string;
  customLotCost: string;
  customQuantity: string;
  setupCost?: string;
  setupQuantity?: string;
  filmCostPerPiece: string;
  filmMeterPrice: string;
  filmOrderLengthM: string;
  totalCostPerPiece: string;
  calculationVersion: string;
  resultHash: string;
  calculationFilmTotal: string;
  /** 시뮬레이터에 입력한 원시 SKU 제품명(자동 채움 전). 발행 필수 검증에 사용. */
  skuNamesRaw?: string[];
  calculationRequest?: CalculationInput;
  digitalFilmPriceApproval?: string;
  customerName?: string;
  customerCode?: string;
  customerContact?: string;
  customerPostalCode?: string;
  customerAddress?: string;
  customerTelephone?: string;
  customerFax?: string;
  customerEmail?: string;
  printingMethod?: string;
  copperPlateCostPerPiece?: string;
  copperPlateCostYen?: string;
  copperColorCount?: string;
  orderPatternCount?: string;
  deliverablePatternLengthM?: string;
  recommendedQuantity?: string;
  originalQuantity?: string;
  selectedCandidateShortage?: boolean;
  purchaseOrder?: PurchaseOrderSnapshot;
  sascheCandidate?: SascheCandidate;
  sascheCandidates?: SascheCandidate[];
  sascheOverToleranceReason?: string;
  calculationChecklistSnapshot?: import("./calculation-checklist").CalculationChecklistSnapshot;
  pricingSnapshot?: {
    id: string;
    sha256: string;
    publicProjection: ReturnedPublicProjection;
  };
}

function withCalculatedFilmPrices(
  result: CostResult,
  request: CalculationInput | undefined,
): CalculationInput | undefined {
  if (!request || result.printingMethod !== "digital") return request;

  // 保存する計算根拠には、サーバーが試算で実際に使った単価を残す。
  try {
    const { parameters } = JSON.parse(result.audit.governedInputJson) as Pick<CalculationInput, "parameters">;
    if (parameters?.filmUnitPrices) {
      return { ...request, parameters: { ...request.parameters, filmUnitPrices: parameters.filmUnitPrices } };
    }
  } catch {
    // Older results may lack the audited input.
  }
  return request;
}

export function buildQuotationDraft(
  result: CostResult,
  context: {
    widthMm: string;
    lengthMm: string;
    connected: string;
    skuNames: string[];
    targetMargin: string;
    printingMethod?: string;
    customerName?: string;
    customerCode?: string;
    customerContact?: string;
    customerPostalCode?: string;
    customerAddress?: string;
    customerTelephone?: string;
    customerFax?: string;
    customerEmail?: string;
    parameters?: CostParameters;
    quotationNumber: string;
    sourceHash: string;
    resultHash: string;
    filmComposition: string;
    webWidthMm: number;
    lanes: number;
    pitchMm: string;
    pitchAddMm: string;
    prodMultiplier: number;
    colorCount: number;
    skus?: {
      name?: string;
      quantity: string;
      fillMl: string;
      colorCount: string;
      requiredLengthM?: string;
      orderLengthM?: string;
      multiplier?: number;
      webWidthMm?: number;
      appliedBand?: string;
    }[];
    lossRate: string;
    bulkUnitPrice: string;
    setupCost?: string;
    setupQuantity?: string;
    gravureParameters?: GravureRollParameters;
    calculationRequest?: CalculationInput;
    originalQuantity?: string;
    selectedCandidateShortage?: boolean;
    pricingSnapshot?: {
      id: string;
      sha256: string;
      publicProjection: import("./gravure-price-store").ReturnedPublicProjection;
    };
  },
): QuotationDraft {
  // 見積単価の基準は「1連相当の加工原価×連結加算率」。バルクは別ラインで計上する。
  const connectedFillingSurcharge = D(CONNECTED_FILLING_SURCHARGE[result.connectedChambers] ?? "0");
  // 加算率の倍率を厳密に保つため中間基準値は丸めない（最終単価で小数第1位へ切り上げ）。
  // 基本額は 1連基準 × 連結室数（2連なら6+6=12円）、その基本額に加算率を乗じる。
  // グラビアは ①+② の実原価合計を基準にし、連結加算率（2連+20%、3連/4連+80%）を上乗せする。
  const pricingFillingCost = result.printingMethod === "gravure"
    ? D(result.costComponents.variableProcessing).plus(result.costComponents.fixedLot).div(result.quantity)
      .times(D(1).plus(connectedFillingSurcharge))
    : result.singleConnectedProcessingCostPerPiece
    ? D(result.singleConnectedProcessingCostPerPiece)
      .times(D(result.connectedChambers))
      .times(D(1).plus(connectedFillingSurcharge))
    : D(result.costPerPieceComponents.variableProcessing).plus(result.costPerPieceComponents.fixedLot);
  const productSummary = context.skuNames.filter(Boolean).join(" / ") || "パウチ製品";
  const activeWidthMm = activeMaterialWidthMm(result);
  const calculationRequest = withCalculatedFilmPrices(result, context.calculationRequest);

  return {
    productSummary,
    sizeSummary: `${context.widthMm}×${context.lengthMm}mm / ${context.connected}連`,
    purchaseOrder: (() => {
      const snapshot = buildPurchaseOrderSnapshot(result, {
        filmComposition: context.filmComposition,
        webWidthMm: activeWidthMm ?? context.webWidthMm,
        lanes: context.lanes,
        pitchMm: context.pitchMm,
        prodMultiplier: context.prodMultiplier,
        colorCount: result.gravure?.copperPlateCount ?? context.colorCount,
        lossRate: context.lossRate,
        gravureParameters: context.gravureParameters,
      });
      if (context.skus?.length) {
        snapshot.skuColorCounts = context.skus.map((sku) => String(sku.colorCount ?? 0));
        snapshot.skuOrderDetails = context.skus.map((sku, index) => {
          const skuCost = result.film.skuCosts[index];
          return {
            skuCode: `SKU-${index + 1}`,
            name: sku.name?.trim() || `充填物${index + 1}`,
            quantity: sku.quantity ?? result.quantity,
            colorCount: sku.colorCount ?? "0",
            requiredLengthM: sku.requiredLengthM ?? skuCost?.requiredLengthM ?? result.film.requiredLengthM,
            orderLengthM: sku.orderLengthM ?? skuCost?.orderLengthM ?? result.film.orderLengthM,
            webWidthMm: skuCost?.webWidthMm
              ?? (result.gravure ? activeWidthMm : sku.webWidthMm ?? activeWidthMm)
              ?? context.webWidthMm,
            multiplier: sku.multiplier ?? skuCost?.multiplier ?? 1,
          };
        });
      }
      return snapshot;
    })(),
    quantity: result.quantity,
    targetMargin: context.targetMargin,
    customLotCost: result.customCharge,
    customQuantity: "1",
    setupCost: context.setupCost ?? "0",
    setupQuantity: context.setupQuantity ?? "1",
    // 見積書の充填・加工はバルクを除いた加工のみ。バルクは bulkCostPerPiece で別管理。
    fillingCostPerPiece: D(result.costPerPieceComponents.variableProcessing)
      .plus(result.costPerPieceComponents.fixedLot)
      .toString(),
    bulkCostPerPiece: result.costPerPieceComponents.bulk,
    pricingFillingCostPerPiece: pricingFillingCost.toString(),
    filmCostPerPiece: result.costPerPieceComponents.film,
    filmMeterPrice: result.film.unitPrice,
    filmOrderLengthM: result.film.orderLengthM,
    totalCostPerPiece: result.totalCostPerPiece,
    calculationVersion: result.audit.calculationVersion,
    resultHash: result.audit.resultJsonSha256,
    calculationFilmTotal: result.film.filmTotal,
    // 자동 채움(充填物N) 전의 원시 제품명. 발행 필수 검증에 사용.
    skuNamesRaw: (context.skus ?? []).map((sku) => sku.name?.trim() ?? ""),
    calculationRequest,
    digitalFilmPriceApproval: result.audit.digitalFilmPriceApproval,
    printingMethod: context.printingMethod,
    customerName: context.customerName,
    customerContact: context.customerContact,
    customerCode: context.customerCode,
    customerPostalCode: context.customerPostalCode,
    customerAddress: context.customerAddress,
    customerTelephone: context.customerTelephone,
    customerFax: context.customerFax,
    customerEmail: context.customerEmail,
    originalQuantity: context.originalQuantity,
    selectedCandidateShortage: context.selectedCandidateShortage,
    ...(context.pricingSnapshot ? { pricingSnapshot: context.pricingSnapshot } : {}),
    ...(context.printingMethod === "gravure" ? {
      copperPlateCostPerPiece: result.copperPlateCostPerPiece,
      copperPlateCostYen: result.copperPlateCost,
      copperColorCount: String(result.gravure?.copperPlateCount ?? context.colorCount),
      sascheCandidate: result.sasche,
      sascheCandidates: result.sascheCandidates,
      orderPatternCount: String(result.orderPatternCount ?? 1),
      deliverablePatternLengthM: result.deliverablePatternLengthM ?? "5500",
      recommendedQuantity: result.recommendedQuantity ?? result.quantity,
    } : { copperColorCount: "0" }),
    calculationChecklistSnapshot: buildCalculationChecklistSnapshot(result, {
      quotationNumber: context.quotationNumber,
      customerName: context.customerName,
      customerCode: context.customerCode,
      printingMethod: context.printingMethod ?? "digital",
      sourceHash: context.resultHash,
      resultHash: context.resultHash,
      widthMm: context.widthMm,
      lengthMm: context.lengthMm,
      parameters: result.printingMethod === "digital" && calculationRequest?.parameters?.filmUnitPrices
        ? { ...defaultParameters, ...context.parameters, filmUnitPrices: calculationRequest.parameters.filmUnitPrices }
        : context.parameters,
      filmComposition: context.filmComposition,
      webWidthMm: context.webWidthMm,
      lanes: context.lanes,
      pitchMm: context.pitchMm,
      pitchAddMm: context.pitchAddMm,
      prodMultiplier: context.prodMultiplier,
      colorCount: context.colorCount,
      skus: context.skus,
      lossRate: context.lossRate,
      bulkUnitPrice: context.bulkUnitPrice,
      setupCost: context.setupCost,
      setupQuantity: context.setupQuantity,
      gravureParameters: context.gravureParameters,
    }),
  };
}

export function buildRecalculatedQuotationDraft(
  result: CostResult,
  request: CalculationInput,
  document: Pick<QuotationDraft, "customerName" | "customerCode" | "customerPostalCode" | "customerAddress"
    | "customerContact" | "customerTelephone" | "customerFax" | "customerEmail" | "targetMargin" | "selectedCandidateShortage">
    & { quotationNumber: string; filmComposition: string; skuNames: string[] },
  pricingSnapshot?: QuotationDraft["pricingSnapshot"],
): QuotationDraft {
  const { spec } = request;
  const standard = standardSizeMasterForSpec(spec);
  const size = spec.isCustom
    ? deriveCustomSizeMaster(standard, String(spec.customWidthMm ?? standard.widthMm), String(spec.customLengthMm ?? standard.lengthMm))
    : standard;
  const parameters = { ...defaultParameters, ...request.parameters };
  const hash = result.audit.resultJsonSha256;
  return buildQuotationDraft(result, {
    ...document,
    sourceHash: hash,
    resultHash: hash,
    printingMethod: result.printingMethod,
    widthMm: size.widthMm,
    lengthMm: size.lengthMm,
    connected: String(result.connectedChambers),
    webWidthMm: size.webWidthMm,
    lanes: size.lanes,
    pitchMm: D(size.lengthMm).plus(size.pitchAddMm).toString(),
    pitchAddMm: size.pitchAddMm,
    prodMultiplier: size.prodMultiplier,
    colorCount: spec.colorCount,
    lossRate: parameters.lossRate,
    bulkUnitPrice: String(spec.bulkUnitPrice),
    parameters,
    setupCost: result.setupCostUnit,
    setupQuantity: result.setupQuantity,
    gravureParameters: request.gravureParameters,
    calculationRequest: request,
    pricingSnapshot,
    skus: result.film.skuCosts.map((sku, index) => ({
      ...sku,
      name: document.skuNames[index] ?? sku.name,
      fillMl: sku.fillMlPerChamber,
    })),
  });
}

export function parseQuotationDraft(value: unknown): QuotationDraft | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<QuotationDraft>;
  const required = [
    candidate.productSummary,
    candidate.sizeSummary,
    candidate.quantity,
    candidate.targetMargin,
    candidate.fillingCostPerPiece,
    candidate.filmCostPerPiece,
    candidate.filmMeterPrice,
    candidate.filmOrderLengthM,
    candidate.totalCostPerPiece,
    candidate.calculationVersion,
    candidate.resultHash,
    candidate.calculationFilmTotal,
  ];
  if (required.some((item) => typeof item !== "string" || item.trim() === "")) return null;
  return candidate as QuotationDraft;
}

export function buildRedactedQuotationDraft(
  projection: ReturnedPublicProjection,
  context: {
    productSummary: string;
    sizeSummary: string;
    targetMargin: string;
  },
): QuotationDraft {
  const selected = projection.candidates.find((candidate) => candidate.id === projection.selectedCandidateId)
    ?? projection.candidates[0];
  if (!selected) throw new Error("redacted_projection_invalid");
  return {
    productSummary: context.productSummary,
    sizeSummary: context.sizeSummary,
    quantity: projection.quantity,
    targetMargin: context.targetMargin,
    customLotCost: "0",
    customQuantity: "1",
    setupCost: "0",
    setupQuantity: "1",
    fillingCostPerPiece: "0",
    bulkCostPerPiece: "0",
    pricingFillingCostPerPiece: "0",
    filmCostPerPiece: selected.filmCostPerPieceYen,
    filmMeterPrice: D(selected.requiredLengthM).gt(0)
      ? D(selected.filmTotalYen).div(selected.requiredLengthM).toString()
      : "0",
    filmOrderLengthM: selected.orderLengthM,
    totalCostPerPiece: selected.allInCostPerPieceYen ?? selected.filmCostPerPieceYen,
    calculationVersion: projection.calculationVersion,
    resultHash: projection.resultHash,
    calculationFilmTotal: selected.filmTotalYen,
    skuNamesRaw: [context.productSummary],
    printingMethod: projection.printingMethod,
    pricingSnapshot: {
      id: projection.pricingSnapshot.id,
      sha256: projection.pricingSnapshot.sha256,
      publicProjection: projection,
    },
  };
}
