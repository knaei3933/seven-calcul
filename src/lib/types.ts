export type Design = "round" | "circle" | "tube" | "bottle" | "xraRound" | "mouthWash";
export type SizeKey =
  | "round-50x60"
  | "round-50x80"
  | "round-60x80"
  | "round-60x100"
  | "round-60x120"
  | "round-70x120"
  | "round-60x80-2"
  | "round-70x120-3"
  | "circle-70x70"
  | "tube-35x60"
  | "tube-35x80"
  | "tube-50x90"
  | "tube-70x120"
  | "bottle-35x60"
  | "bottle-35x80"
  | "bottle-50x90"
  | "bottle-70x120"
  | "xra-38.5x90"
  | "mouthwash-40x145";

export type PriceBand = "lte570" | "571to740";
export type FillingMethod = "hopper" | "pressure";
export type PrintingMethod = "digital" | "gravure";
export type FilmPriceMode = "color_specific" | "common_fallback";

export interface SizeMaster {
  key: SizeKey;
  design: Design;
  label: string;
  widthMm: DecimalValue;
  lengthMm: DecimalValue;
  pitchAddMm: DecimalValue;
  lanes: number;
  webWidthMm: number;
  largeLotWebWidthMm?: number;
  priceBand: PriceBand;
  prodMultiplier: number;
  /** 연결 전용 마스터(-2/-3): lanes を「피치 1번에 나오는 제품 수」로 그대로 사용한다. */
  perPitchFromLanes?: boolean;
}

export interface PouchSpec {
  sizeKey: SizeKey;
  customWidthMm?: DecimalValue;
  customLengthMm?: DecimalValue;
  fillMlPerChamber: DecimalValue;
  connectedChambers: 1 | 2 | 3 | 4;
  fillingMethod: FillingMethod;
  fillingLanes: number;
  isCustom: boolean;
  colorCount: number;
  bulkUnitPrice: DecimalValue;
  /** 連結室ごとの液体構成。未指定時は全室で fillMlPerChamber＋bulkUnitPrice を使用（従来互換）。 */
  chambers?: ChamberFill[];
  skuCount: number;
  skuQuantities?: DecimalValue[];
  skuNames?: string[];
  skuFillMlPerChamber?: DecimalValue[];
  skuColorCounts?: DecimalValue[];
  /** SKUごとのバルク（液）名。同一性判定の一次キー。 */
  skuBulkNames?: string[];
  /** 室構成があるときのSKU→室→液名。skuBulkNames（SKUごとの単純名）と誤用しない。 */
  skuBulkRoomNames?: string[][];
  /** SKU別のバルク単価。室構成がないときの費用計算に使用。 */
  skuBulkUnitPrices?: DecimalValue[];
  /** SKU別の室構成。未指定時はchambers（全SKU共通）を使用。 */
  skuChambers?: ChamberFill[][];
  setupCost?: DecimalValue;
  setupQuantity?: DecimalValue;
}

export interface CostParameters {
  lossRate: DecimalValue;
  lossMinM: DecimalValue;
  domesticShippingPerTrip: DecimalValue;
  overseasShippingPerTrip: DecimalValue;
  customsThreshold: DecimalValue;
  customsHighCharge: DecimalValue;
  customsPerTrip: DecimalValue;
  bulkLossRate: DecimalValue;
  fillTestRuns: DecimalValue;
  laborPerHour: DecimalValue;
  machineChargePerHour: DecimalValue;
  productionSpeedPerMinute: DecimalValue;
  inspectionSpeed: DecimalValue;
  setupTime: DecimalValue;
  cleanupTime: DecimalValue;
  customPouchCharge: DecimalValue;
  hopperInitialChargeMl: DecimalValue;
  pressureInitialChargeMl: DecimalValue;
  digitalFilmMinTotalM: DecimalValue;
  digitalFilmMinSkuM: DecimalValue;
  commissionRate: DecimalValue;
  sellerProfitRate: DecimalValue;
  filmUnitPrices: Record<PriceBand, Record<"500" | "1000" | "1500", DecimalValue>>;
  shippingUnitsM: Record<"500" | "400", number[]>;
}

export type DecimalValue = string;

/** 連結パウチの1室ごとの充填構成（液体ごとに量・単価を設定できる）。 */
export interface ChamberFill {
  liquidName?: string;
  fillMl: DecimalValue;
  bulkUnitPrice?: DecimalValue;
}
export type QuotationStatus = "draft" | "sent" | "approved" | "rejected" | "expired";
