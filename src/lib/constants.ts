import type { CostParameters, DecimalValue, PouchSpec, SizeMaster, SizeKey } from "./types";

export type { SizeKey };
import { D } from "./decimal";

export const CALCULATION_VERSION = "2026-12.1";
export const GRAVURE_MASTER_CALCULATION_VERSION = "2026-12.1-gravure-master";

/** 필름 식 변경(2026-12.1) 이전 버전으로 저장된 견적 여부. provenance 검증 시 구 식으로 재계산한다. */
export function isLegacyFilmFormulaVersion(version: unknown): boolean {
  return typeof version === "string" && version.trim() !== ""
    && version !== CALCULATION_VERSION
    && version !== GRAVURE_MASTER_CALCULATION_VERSION;
}

/**
 * 連結形式別の充填・加工単価加算率（1連を基準した見積単価への加算）。
 * 基本額は「1連単価 × 連結室数」（2連なら6+6=12円）とし、その基本額に加算率を乗じる。
 * 例: 1連で6円なら 2連=(6+6)×1.2=14.4円、3連=(6×3)×1.8=32.4円、4連=(6×4)×1.8=43.2円。
 */
export const CONNECTED_FILLING_SURCHARGE: Record<1 | 2 | 3 | 4, string> = {
  1: "0",
  2: "0.2",
  3: "0.8",
  4: "0.8",
};

/**
 * 連結形式別の実効生産速度係数（1連基準速度に対する倍率）。
 * 1回のサイクルで作れる製品数は 1連=4個（4列）／2連=2個／3連=1個／4連=1個。
 * 3列でも4列でも1回に1個しか出来ないため、3連と4連の速度は同じ（1/4）。
 */
export const CONNECTED_PRODUCTION_SPEED_FACTOR: Record<1 | 2 | 3 | 4, string> = {
  1: "1",
  2: "0.5",
  3: "0.25",
  4: "0.25",
};

/**
 * 機械チャージの算定基準（設計ドキュメント 6.3 機械関連）。
 * 機械チャージ/時間 = (取得価額÷耐用年数 + 年間電力量×電力単価) ÷ 年間稼働時間
 * ※ 月額賃借料（74,100円/月）は計算から除外（2026-09 仕様変更）。
 */
export const machineChargeBasis = {
  acquisitionCostYen: "25000000",
  usefulLifeYears: "7",
  annualElectricityKwh: "10800",
  electricityUnitPriceYen: "32",
  annualOperatingHours: "1800",
} as const;

export function machineChargePerHourFromBasis(basis: typeof machineChargeBasis = machineChargeBasis): string {
  const annualDepreciation = D(basis.acquisitionCostYen).div(basis.usefulLifeYears);
  const annualElectricity = D(basis.annualElectricityKwh).times(basis.electricityUnitPriceYen);
  return annualDepreciation.plus(annualElectricity).div(basis.annualOperatingHours).toString();
}

export function defaultProductionSpeedForFillMl(fillMl: number | string): number {
  const fill = Number(fillMl);
  if (!Number.isFinite(fill) || fill <= 0) return 120;
  if (fill <= 2) return 120;
  if (fill <= 4) return 100;
  return 80;
}

export function defaultProductionSpeedForSpec(spec: {
  sizeKey: SizeKey;
  isCustom?: boolean;
  customWidthMm?: DecimalValue;
  customLengthMm?: DecimalValue;
  fillMlPerChamber: DecimalValue;
}): number {
  const master = sizeMaster[spec.sizeKey as SizeKey];
  const width = Number(spec.isCustom ? spec.customWidthMm ?? master?.widthMm ?? 0 : master?.widthMm ?? spec.customWidthMm ?? 0);
  const length = Number(spec.isCustom ? spec.customLengthMm ?? master?.lengthMm ?? 0 : master?.lengthMm ?? spec.customLengthMm ?? 0);
  const isMouthwash40x145 = spec.sizeKey === "mouthwash-40x145"
    && (!spec.isCustom || (Number.isFinite(width) && Number.isFinite(length) && width === 40 && length === 145));
  if (isMouthwash40x145) return 60;
  return defaultProductionSpeedForFillMl(spec.fillMlPerChamber);
}

export const sizeMaster: Record<SizeKey, SizeMaster> = {
  "round-50x60": base("round-50x60", "round", "ラウンド 50×60", 50, 60, 4, 476, "lte570", 6, 1),
  "round-50x80": base("round-50x80", "round", "ラウンド 50×80", 50, 80, 4, 476, "lte570", 8, 1),
  "round-60x80": base("round-60x80", "round", "ラウンド 60×80（2連可）", 60, 80, 4, 556, "lte570", 6, 1),
  "round-60x100": base("round-60x100", "round", "ラウンド 60×100", 60, 100, 4, 580, "571to740", 6, 1),
  "round-60x120": base("round-60x120", "round", "ラウンド 60×120", 60, 120, 4, 556, "lte570", 6, 1),
  "round-70x120": base("round-70x120", "round", "ラウンド 70×120（3連可）", 70, 120, 4, 620, "571to740", 6, 1),
  // 연결 전용 마스터: lanes = 피치 1번에 나오는 제품 수(오너 답 2026-12-18).
  // 60×80 2연 = 피치당 2개, 70×120 3연 = 피치당 1개(3연이라면 열 수는 1).
  "round-60x80-2": { ...base("round-60x80-2", "round", "ラウンド 60×80（2連）", 60, 80, 2, 512, "lte570", 6, 1), perPitchFromLanes: true },
  "round-70x120-3": { ...base("round-70x120-3", "round", "ラウンド 70×120（3連）", 70, 120, 1, 464, "lte570", 6, 1), perPitchFromLanes: true },
  "circle-70x70": base("circle-70x70", "circle", "丸形 70×70", 70, 70, 4, 620, "571to740", 6, 1),
  "tube-35x60": switchable("tube-35x60", "tube", "チューブ 35×60", 35, 60),
  "tube-35x80": switchable("tube-35x80", "tube", "チューブ 35×80", 35, 80),
  "tube-50x90": base("tube-50x90", "tube", "チューブ 50×90", 50, 90, 4, 476, "lte570", 6, 1),
  "tube-70x120": base("tube-70x120", "tube", "チューブ 70×120", 70, 120, 4, 620, "571to740", 6, 1),
  "bottle-35x60": switchable("bottle-35x60", "bottle", "ボトル型 35×60", 35, 60),
  "bottle-35x80": switchable("bottle-35x80", "bottle", "ボトル型 35×80", 35, 80),
  "bottle-50x90": base("bottle-50x90", "bottle", "ボトル型 50×90", 50, 90, 4, 476, "lte570", 6, 1),
  "bottle-70x120": base("bottle-70x120", "bottle", "ボトル型 70×120", 70, 120, 4, 620, "571to740", 6, 1),
  "xra-38.5x90": switchableWeb("xra-38.5x90", "xraRound", "Xraラウンド 38.5×90", 38.5, 90, 368),
  "mouthwash-40x145": base("mouthwash-40x145", "mouthWash", "マウスウォッシュ用 40×145", 40, 145, 4, 396, "lte570", 6, 1),
};

export function standardSizeMasterForSpec(spec: Pick<PouchSpec, "sizeKey" | "connectedChambers">): SizeMaster {
  const base = sizeMaster[spec.sizeKey];
  if (!base) throw new Error("size_not_found");
  if (spec.sizeKey === "round-60x80" && spec.connectedChambers === 2) return sizeMaster["round-60x80-2"];
  if (spec.sizeKey === "round-70x120" && spec.connectedChambers === 3) return sizeMaster["round-70x120-3"];
  return base;
}

export const defaultParameters: CostParameters = {
  lossRate: "0.10",
  lossMinM: "80",
  domesticShippingPerTrip: "2000",
  overseasShippingPerTrip: "16000",
  customsThreshold: "200000",
  customsHighCharge: "6600",
  customsPerTrip: "200",
  bulkLossRate: "0.1",
  fillTestRuns: "500",
  laborPerHour: "2500",
  machineChargePerHour: machineChargePerHourFromBasis(),
  productionSpeedPerMinute: "100",
  inspectionSpeed: "1500",
  setupTime: "3",
  cleanupTime: "2",
  customPouchCharge: "285400",
  hopperInitialChargeMl: "2000",
  pressureInitialChargeMl: "8000",
  digitalFilmMinTotalM: "500",
  digitalFilmMinSkuM: "300",
  commissionRate: "0.20",
  sellerProfitRate: "0.12",
  filmUnitPrices: {
    lte570: { "500": "328", "1000": "252", "1500": "226" },
    "571to740": { "500": "365", "1000": "280", "1500": "252" },
  },
  shippingUnitsM: {
    "500": [356, 396, 464, 476, 512, 736],
    "400": [556, 580, 620],
  },
};

function base(
  key: SizeKey,
  design: SizeMaster["design"],
  label: string,
  widthMm: number,
  lengthMm: number,
  lanes: number,
  webWidthMm: number,
  priceBand: SizeMaster["priceBand"],
  pitchAddMm: number,
  prodMultiplier: number,
): SizeMaster {
  return { key, design, label, widthMm: String(widthMm), lengthMm: String(lengthMm), pitchAddMm: String(pitchAddMm), lanes, webWidthMm, priceBand, prodMultiplier };
}

function switchable(key: SizeKey, design: SizeMaster["design"], label: string, widthMm: number, lengthMm: number): SizeMaster {
  return { ...base(key, design, label, widthMm, lengthMm, 4, 356, "lte570", 6, 1), largeLotWebWidthMm: 736 };
}

function switchableWeb(key: SizeKey, design: SizeMaster["design"], label: string, widthMm: number, lengthMm: number, webWidthMm: number): SizeMaster {
  return { ...base(key, design, label, widthMm, lengthMm, 4, webWidthMm, "lte570", 6, 1), largeLotWebWidthMm: 736 };
}
