import Decimal from "decimal.js";
import { defaultParameters } from "./constants";
import { D } from "./decimal";
import { QuotationValidationError } from "./digital-film";
import type { CostParameters, PriceBand, SizeMaster } from "./types";

export interface FilmFormulaOptions {
  /** 저장된 calculationVersion(구버전) provenance 검증용: 구 식(연결수÷열수 분수 배율)으로 계산한다. */
  legacy?: boolean;
  /** 구버전 결과 audit 에 싣을 저장 버전 문자열(해시 재현용). */
  calculationVersion?: string;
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
let filmFormulaAuditVersion: string | undefined;

/** 저장된 calculationVersion(구버전)의 식으로 동기 계산을 실행한다.
 * calculationVersion 을 지정하면 결과 audit 에도 그 버전을 싣는다(구버전 해시 재현). */
export function withFilmFormula<T>(options: FilmFormulaOptions | undefined, run: () => T): T {
  const previousLegacy = legacyFilmFormula;
  const previousVersion = filmFormulaAuditVersion;
  legacyFilmFormula = options?.legacy === true;
  filmFormulaAuditVersion = options?.calculationVersion;
  try {
    return run();
  } finally {
    legacyFilmFormula = previousLegacy;
    filmFormulaAuditVersion = previousVersion;
  }
}

/** 구버전 검증 중이면 결과 audit 에 싣을 저장 버전 문자열. */
export function currentFilmFormulaAuditVersion(): string | undefined {
  return legacyFilmFormula ? filmFormulaAuditVersion : undefined;
}

/** 구버전(4048dbb) 엔진 의미론(후보 변형 포함) 재현 중인지. */
export function legacyFilmFormulaActive(): boolean {
  return legacyFilmFormula;
}

export function calculateRequiredProductionLength(
  size: SizeMaster,
  quantity: string | number | Decimal,
  lossRate: string = defaultParameters.lossRate,
  connectedChambers = 1,
): Decimal {
  const pitch = D(size.lengthMm).plus(size.pitchAddMm);
  const base = D(quantity)
    .div(D(1).minus(lossRate))
    .times(pitch)
    .div(1000);
  if (legacyFilmFormula) {
    // 4048dbb 식은 분수 배율 D(연결수)÷D(열수)를 곱한다 — Decimal 연산 순서·형태까지
    // 그대로 재현해야 최하위 자릿수(해시)가 일치한다.
    return base.times(D(connectedChambers).div(size.lanes));
  }
  return base.div(sellablePouchesPerPitch(size, connectedChambers));
}

/**
 * 제작 가능 장수·필요 길이 양쪽에서 쓰는 「피치당 제품 수」 배율.
 * 구버전 검증 시에는 4048dbb 식(연결수÷열수, 분수 배율)을 그대로 되돌린다.
 */
export function sellablePouchFactor(
  size: Pick<SizeMaster, "lanes" | "perPitchFromLanes">,
  connectedChambers: number,
): Decimal {
  if (legacyFilmFormula) return D(size.lanes).div(connectedChambers);
  return D(sellablePouchesPerPitch(size, connectedChambers));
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