import Decimal from "decimal.js";
import { defaultParameters } from "./constants";
import { D } from "./decimal";
import { QuotationValidationError } from "./digital-film";
import type { CostParameters, PriceBand, SizeMaster } from "./types";

export interface FilmFormulaOptions {
  /** 저장된 calculationVersion(구버전) provenance 검증용: 구 식(연결수÷열수 분수 배율)으로 계산한다. */
  legacy?: boolean;
}

/**
 * 한 번의 피치(길이 방향 1스텝)에서 완성되는 판매 가능 파우치 수.
 * - 일반 마스터(1연용 lanes=단실 열 수): 연결실은 폭 방향으로 열을 차지하므로
 *   floor(열수 ÷ 연결수). 남는 열은 다음 피치로 이어받을 수 없다.
 * - 연결 전용 마스터(perPitchFromLanes, 예: round-60x80-2/-3): lanes 자체가
 *   「피치 1번에 나오는 제품 수」이므로 나누지 않는다(오너 답 2026-12-18).
 */
export function sellablePouchesPerPitch(
  size: Pick<SizeMaster, "lanes" | "perPitchFromLanes">,
  connectedChambers: number,
): number {
  if (size.perPitchFromLanes) {
    const perPitch = Math.max(1, Math.floor(Math.max(0, size.lanes)));
    return perPitch;
  }
  const chambers = Math.max(1, Math.floor(connectedChambers));
  const perPitch = Math.floor(Math.max(0, size.lanes) / chambers);
  if (perPitch < 1) throw new QuotationValidationError("film_lanes_insufficient_for_connected_chambers");
  return perPitch;
}

// 구버전 provenance 검증은 동기 계산 안에서만 일어난다(단일 스레드 가정).
let legacyFilmFormula = false;

/** 저장된 calculationVersion(구버전)의 식으로 동기 계산을 실행한다. */
export function withFilmFormula<T>(options: FilmFormulaOptions | undefined, run: () => T): T {
  const previous = legacyFilmFormula;
  legacyFilmFormula = options?.legacy === true;
  try {
    return run();
  } finally {
    legacyFilmFormula = previous;
  }
}

export function calculateRequiredProductionLength(
  size: SizeMaster,
  quantity: string | number | Decimal,
  lossRate: string = defaultParameters.lossRate,
  connectedChambers = 1,
): Decimal {
  const pitch = D(size.lengthMm).plus(size.pitchAddMm);
  // 구버전(≤2026-10.1) 식을 그대로 재현한다(분수 배율, 0 가드 없음).
  const factor = legacyFilmFormula
    ? D(connectedChambers).div(size.lanes)
    : D(1).div(sellablePouchesPerPitch(size, connectedChambers));
  return D(quantity)
    .div(D(1).minus(lossRate))
    .times(pitch)
    .div(1000)
    .times(factor);
}

/**
 * 確定済みサイズマスタの「原反幅 ÷ 列数」から求めた1列あたり原反幅の基準点。
 * 35mm→356/4=89, 38.5mm→368/4=92, 45mm→396/4=99, 50mm→476/4=119, 60mm→556/4=139, 70mm→620/4=155
 */
const PER_LANE_WEB_ANCHORS: ReadonlyArray<{ widthMm: number; perLaneMm: number }> = [
  { widthMm: 35, perLaneMm: 89 },
  { widthMm: 38.5, perLaneMm: 92 },
  { widthMm: 45, perLaneMm: 99 },
  { widthMm: 50, perLaneMm: 119 },
  { widthMm: 60, perLaneMm: 139 },
  { widthMm: 70, perLaneMm: 155 },
];

function perLaneWebWidth(widthMm: Decimal): Decimal {
  const first = PER_LANE_WEB_ANCHORS[0];
  const last = PER_LANE_WEB_ANCHORS[PER_LANE_WEB_ANCHORS.length - 1];
  if (widthMm.lte(first.widthMm)) return D(first.perLaneMm);
  if (widthMm.gte(last.widthMm)) return D(last.perLaneMm);
  for (let index = 1; index < PER_LANE_WEB_ANCHORS.length; index += 1) {
    const prev = PER_LANE_WEB_ANCHORS[index - 1];
    const next = PER_LANE_WEB_ANCHORS[index];
    if (widthMm.lte(next.widthMm)) {
      const ratio = widthMm.minus(prev.widthMm).div(next.widthMm - prev.widthMm);
      return D(prev.perLaneMm).plus(ratio.times(next.perLaneMm - prev.perLaneMm));
    }
  }
  return D(last.perLaneMm);
}

export function deriveCustomSizeMaster(base: SizeMaster, widthMm: string, lengthMm: string): SizeMaster {
  const perLane = perLaneWebWidth(D(widthMm));
  const webWidthMm = perLane.times(base.lanes).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  const priceBand: PriceBand = webWidthMm <= 570 ? "lte570" : "571to740";
  return {
    ...base,
    widthMm: D(widthMm).toString(),
    lengthMm: D(lengthMm).toString(),
    webWidthMm,
    largeLotWebWidthMm: base.largeLotWebWidthMm,
    priceBand,
  };
}

export function shippingUnitForWidth(webWidthMm: number, params: CostParameters): "400" | "500" {
  if (params.shippingUnitsM["500"].includes(webWidthMm)) return "500";
  if (params.shippingUnitsM["400"].includes(webWidthMm)) return "400";
  return webWidthMm < 530 ? "500" : "400";
}