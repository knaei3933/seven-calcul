import { describe, expect, it } from 'vitest';
import { QuotationValidationError } from '@/lib/digital-film';
import { sizeMaster } from '@/lib/constants';
import { calculateRequiredProductionLength, sellablePouchesPerPitch } from '@/lib/size-calculations';

// M3(오너 답 12/18): 연결 전용 마스터(-2/-3)의 lanes 는 「피치 1번에 나오는 제품 수」
const perPitch = (sizeKey: string, connected: number) => sellablePouchesPerPitch((sizeMaster as unknown as Record<string, { lanes: number; perPitchFromLanes?: boolean }>)[sizeKey], connected);

// 오너 보고(2026-12-18): 3열(3연) 파우치 2150m 원단으로 코드는 3만 장을 내놓지만
// 실제로는 2만 장 언저리밖에 만들 수 없다.
// 3연 제품은 원단 폭 방향으로 3열을 차지한다. 4열 원단에서는 피치 1회당
// 완성되는 제품이 floor(4÷3)=1개뿐이고, 남는 1열은 다음 피치로 이어받을 수 없다.
// 따라서 필요 길이 = 수량 × 피치 ÷ 1000 ÷ 피치당제품수 ÷ (1−로스율) 이고,
// '× 연결수 ÷ 열수'처럼 분수 배율(3/4)을 쓰면 필요 길이를 3/4로 과소계산한다.
describe('film length ↔ pieces conversion', () => {
  it('counts products per pitch as floor(lanes ÷ connected chambers) on general masters', () => {
    const lanesOf = (key: string) => (sizeMaster as Record<string, { lanes: number }>)[key].lanes;
    expect(sellablePouchesPerPitch({ lanes: lanesOf('round-60x80') } as never, 1)).toBe(4);
    expect(sellablePouchesPerPitch({ lanes: lanesOf('round-60x80') } as never, 2)).toBe(2);
    expect(sellablePouchesPerPitch({ lanes: lanesOf('round-60x80') } as never, 3)).toBe(1);
    expect(sellablePouchesPerPitch({ lanes: lanesOf('round-60x80') } as never, 4)).toBe(1);
  });

  it('uses lanes as products per pitch on the connected-dedicated masters', () => {
    // 3연 전용: lanes 1 → 피치당 1개(오너 답)
    expect(perPitch('round-70x120-3', 3)).toBe(1);
    // 2연 전용: lanes 2 → 피치당 2개(오너 답 12/18)
    expect(perPitch('round-60x80-2', 2)).toBe(2);
  });

  it('rejects lane layouts that cannot complete a connected product', () => {
    expect(() => sellablePouchesPerPitch({ lanes: 2 } as never, 3)).toThrow(QuotationValidationError);
  });

  it('makes one product per pitch when 3 chambers sit on the 4-lane 60×80 web', () => {
    const size = sizeMaster['round-60x80']; // 4열, 피치 86mm
    // 30,000개 × 86mm ÷ 1000 ÷ 1 ÷ (1−0.10) = 2866.67m
    // (기존 식은 ×3÷4를 곱해 2150m을 내놓았다)
    expect(Number(calculateRequiredProductionLength(size, 30000, '0.10', 3))).toBeCloseTo(2866.6666667, 4);
  });

  it('keeps divisible lane layouts identical to the previous formula', () => {
    const size = sizeMaster['round-60x80'];
    // 2연: 2개/피치 → 50,000 × 86 × 2 ÷ 4 ÷ 1000 ÷ 0.9 = 2388.89m (변경 없음)
    expect(Number(calculateRequiredProductionLength(size, 50000, '0.10', 2))).toBeCloseTo(2388.8888889, 4);
    // 1연: 4개/피치
    expect(Number(calculateRequiredProductionLength(size, 10000, '0.10', 1))).toBeCloseTo(238.8888889, 4);
    // 4연: 1개/피치 → 피치 그대로
    expect(Number(calculateRequiredProductionLength(size, 10000, '0.10', 4))).toBeCloseTo(955.5555556, 4);
  });

  it('keeps the dedicated 3連 master at one product per pitch', () => {
    const size = sizeMaster['round-70x120-3']; // 오너 답: 3연은 열 수 1, 피치당 1개
    expect(size.lanes).toBe(1);
    expect(size.perPitchFromLanes).toBe(true);
    // 20,000개 × 126mm ÷ 1000 ÷ 1 ÷ 0.9 = 2800m (이전 수정과 결과 동일)
    expect(Number(calculateRequiredProductionLength(size, 20000, '0.10', 3))).toBeCloseTo(2800, 4);
  });

  it('halves the required length for 60×80 2連 (2 products per pitch)', () => {
    const size = sizeMaster['round-60x80-2']; // 피치 86mm, 피치당 2개
    // 10,000개 × 86mm ÷ 1000 ÷ 2 ÷ 0.9 = 477.78m (4048dbb 식 955.56m 의 절반)
    expect(Number(calculateRequiredProductionLength(size, 10000, '0.10', 2))).toBeCloseTo(477.7777778, 4);
  });
});
