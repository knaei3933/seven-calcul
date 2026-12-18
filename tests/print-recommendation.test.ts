import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import { defaultParameters, sizeMaster } from "@/lib/constants";
import { calculateGravureRollCost, defaultGravureRollParameters } from "@/lib/gravure-roll";
import { buildPrintCandidates, candidateSkuOrderLengthM, createPrintCandidateContext, digitalCapacity } from "@/lib/print-recommendation";
import { calculatePouchCost, calculateSelectedCandidateCore } from "@/lib/calculation";
import { buildSascheCandidates } from "@/lib/sasche-gravure";
import type { PouchSpec } from "@/lib/types";

const baseSpec: PouchSpec = {
  sizeKey: "tube-35x80",
  fillMlPerChamber: "3",
  connectedChambers: 1,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 2,
  bulkUnitPrice: "0",
  skuCount: 1,
};

function context(spec: PouchSpec = baseSpec, quantity = "133000") {
  return createPrintCandidateContext({
    spec,
    quantity,
    parameters: defaultParameters,
    gravureParameters: defaultGravureRollParameters(),
  });
}

describe("print recommendation engine", () => {
  it("returns a deterministic route-balanced candidate list capped at six", () => {
    const first = buildPrintCandidates(context());
    const second = buildPrintCandidates(context());
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(6);
    expect(first.map((candidate) => candidate.id)).toEqual(second.map((candidate) => candidate.id));
    expect(first.some((candidate) => candidate.route === "D")).toBe(true);
    expect(first.some((candidate) => candidate.route === "Y")).toBe(true);
    expect(first.filter((candidate) => candidate.recommended)).toHaveLength(1);
  });

  it("guarantees digital and gravure representatives before shortage references across quantities", () => {
    for (const quantity of ["20000", "50000", "133000"]) {
      const displayed = buildPrintCandidates(context(baseSpec, quantity));
      const repeat = buildPrintCandidates(context(baseSpec, quantity));
      expect(displayed.length).toBeGreaterThan(0);
      expect(displayed.length).toBeLessThanOrEqual(6);
      expect(displayed.map((candidate) => candidate.id)).toEqual(repeat.map((candidate) => candidate.id));

      const digitalIndex = displayed.findIndex((candidate) => candidate.route === "D");
      const gravureIndex = displayed.findIndex((candidate) => candidate.printingMethod === "gravure");
      expect(digitalIndex).toBeGreaterThanOrEqual(0);
      expect(gravureIndex).toBeGreaterThanOrEqual(0);

      const duplicateShortageIndex = displayed.findIndex((candidate, index) => (
        !candidate.isFulfilling && index !== digitalIndex && index !== gravureIndex
      ));
      if (duplicateShortageIndex >= 0) {
        expect(digitalIndex).toBeLessThan(duplicateShortageIndex);
        expect(gravureIndex).toBeLessThan(duplicateShortageIndex);
      }
    }
  });

  it("prices the natural digital plan exactly and keeps near-target domestic references", () => {
    const nearTargetSpec: PouchSpec = {
      ...baseSpec,
      colorCount: 4,
      skuCount: 1,
      skuQuantities: ["150000"],
      skuColorCounts: ["4"],
    };
    const candidates = buildPrintCandidates(context(nearTargetSpec, "150000"));
    const recommended = candidates.find((candidate) => candidate.recommended)!;
    expect(candidates).toHaveLength(5);
    expect(recommended.route).toBe("D");
    expect(recommended.orderLengthM).toBe("500");
    expect(recommended.capacityQuantity).toBe("41860");
    expect(recommended.isExactQuantity).toBe(true);
    expect(recommended.adjustedQuantity).toBe("150000");
    // 3,500m is closest to the requested quantity; 3,400m is the lower-cost
    // domestic pattern inside the same negotiation window.
    expect(candidates.filter((candidate) => candidate.route === "Y" && !candidate.isFulfilling)
      .map((candidate) => candidate.orderLengthM)).toEqual(["3500", "3400"]);
    for (const candidate of candidates.filter((item) => !item.isFulfilling)) {
      expect(candidate.selectionTag).toBe("目標数近似・不足参考");
      expect(Number(candidate.shortagePieces) / 150000).toBeLessThanOrEqual(0.15);
    }
  });

  it("uses real deliverable capacity and keeps the shortage comparison selectable", () => {
    const rawCandidates = buildPrintCandidates(context(baseSpec, "20000"));
    const rawNatural = rawCandidates.find((candidate) => candidate.route === "D" && candidate.orderLengthM === "500" && candidate.isExactQuantity);
    expect(rawNatural?.capacityQuantity).toBe("19534");
    expect(rawNatural?.adjustedQuantity).toBe("20000");

    const digitalContext = createPrintCandidateContext({
      spec: baseSpec,
      quantity: "20000",
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      printingMethod: "digital",
      basisFilmOrderLengthM: "500",
      basisFilmTotalYen: "182200",
    });
    const displayed = buildPrintCandidates(digitalContext);
    const shortestFulfilling = displayed.find((candidate) => candidate.orderLengthM === "500");
    expect(shortestFulfilling?.recommended).toBe(true);
    expect(D(shortestFulfilling!.incrementalFilmTotalYen!).toNumber()).toBe(0);
    expect(D(shortestFulfilling!.incrementalQuantity!).toNumber()).toBe(0);
  });

  it("keeps the documented 300m-per-SKU digital plan without capacity constraints", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      sizeKey: "round-60x100",
      skuCount: 2,
      skuQuantities: ["10000", "10000"],
      skuColorCounts: ["4", "4"],
    };
    const input = {
      spec,
      quantity: "20000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);

    expect(original.film.orderLengthM).toBe("600");
    expect(original.film.skuCosts.map((sku) => sku.orderLengthM)).toEqual(["300", "300"]);
    expect(original.film.actualQuantity).toBe("16602");

    const candidate = original.recommendationCandidates?.find((item) => (
      item.route === "D" && item.orderLengthM === "600"
    ));
    expect(candidate).toBeDefined();
    expect(candidate!.isFulfilling).toBe(true);
    expect(candidate!.isExactQuantity).toBe(true);
    expect(candidate!.adjustedQuantity).toBe("20000");
    expect(candidate!.capacityQuantity).toBe("16602");
    expect(candidate!.filmOrders?.map((sku) => sku.orderLengthM)).toEqual(["300", "300"]);
    expect(candidate!.shortagePieces).toBe("0");

    const selected = calculatePouchCost({
      ...input,
      selectedCandidateId: candidate!.id,
    });
    expect(selected.quantity).toBe("20000");
    expect(selected.film.orderLengthM).toBe("600");
    expect(selected.film.actualQuantity).toBe("16602");
    expect(D(selected.film.filmTotal).eq(D(candidate!.filmTotalYen))).toBe(true);
  });

  it("does not grow a digital plan to cover requested quantity", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      sizeKey: "round-60x80",
      colorCount: 4,
      skuCount: 1,
      skuQuantities: ["50000"],
      skuColorCounts: ["4"],
    };
    const candidates = buildPrintCandidates(context(spec, "50000"));
    const digital = candidates.filter((candidate) => candidate.route === "D");
    expect(digital).toHaveLength(1);
    expect(digital[0]?.orderLengthM).toBe("500");
    expect(digital[0]?.isFulfilling).toBe(true);
    expect(digital[0]?.isExactQuantity).toBe(true);
    expect(digital[0]?.priceBreak).toBe(true);
    expect(Number(digital[0]?.capacityQuantity)).toBeLessThan(50000);
  });

  it("recommends the cheapest practical candidate within the quantity tolerance", () => {
    const candidates = buildPrintCandidates(context());
    const recommended = candidates.find((candidate) => candidate.recommended)!;
    expect(recommended.route).toBe("D");
    expect(recommended.orderLengthM).toBe("500");
    expect(recommended.capacityQuantity).toBe("41860");
    expect(recommended.isExactQuantity).toBe(true);
    expect(recommended.adjustedQuantity).toBe("133000");
    expect(recommended.capacityPlanningDifference).toBe("-91140");
    expect(D(recommended.filmTotalYen).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toString()).toBe("218900");
    expect(D(recommended.surplusRatio)).toEqual(D("0"));
    const cheaperThanAlternatives = candidates
      .filter((candidate) => candidate.isFulfilling && candidate.isPractical)
      .every((candidate) => (
        D(recommended.filmTotalYen).lte(D(candidate.filmTotalYen))
        || candidate.id === recommended.id
      ));
    expect(cheaperThanAlternatives).toBe(true);

    const smallerOrder = buildPrintCandidates(context(baseSpec, "20000"));
    const smallestFulfilling = smallerOrder
      .filter((candidate) => Number(candidate.adjustedQuantity) >= 20000)
      .sort((left, right) => Number(left.adjustedQuantity) - Number(right.adjustedQuantity))[0];
    expect(smallestFulfilling.route).toBe("D");
    expect(smallestFulfilling.orderLengthM).toBe("500");
    expect(smallestFulfilling.recommended).toBe(true);
  });

  it("preserves a selected digital candidate order length", () => {
    const candidates = buildPrintCandidates(context());
    const candidate = candidates.find((item) => item.route === "D");
    expect(candidate).toBeDefined();
    const result = calculatePouchCost({
      spec: baseSpec,
      quantity: "133000",
      printingMethod: "gravure",
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
      selectedCandidateId: candidate!.id,
    });
    expect(D(result.film.orderLengthM).eq(candidate!.orderLengthM)).toBe(true);
    expect(D(result.costComponents.film).eq(candidate!.filmTotalYen)).toBe(true);
  });

  it("prices Y copper plates from each candidate row, not only the matched-width base row", () => {
    const candidates = buildSascheCandidates({
      webWidthMm: 356,
      requiredLengthM: D("3174.9999999999995"),
      quantity: D("133000"),
      colorCount: D(2),
    });
    const lane1 = candidates.find((item) => item.laneCount === 1);
    const lane2 = candidates.find((item) => item.laneCount === 2);
    expect(lane1).toBeDefined();
    expect(lane2).toBeDefined();
    expect(Number(lane1!.plateUnitPriceYen)).toBeCloseTo(26000 * 1.12, 8);
    expect(Number(lane2!.plateUnitPriceYen)).toBeCloseTo(32000 * 1.12, 8);
  });

  it("calculates a selected candidate at its 1,000-piece planning quantity", () => {
    const input = {
      spec: baseSpec,
      quantity: "133000",
      printingMethod: "gravure" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);
    const candidate = original.recommendationCandidates?.[0];
    expect(candidate).toBeDefined();
    const selected = calculatePouchCost({ ...input, selectedCandidateId: candidate!.id });
    expect(selected.quantity).toBe(candidate!.adjustedQuantity);
    expect(selected.printingMethod).toBe(candidate!.printingMethod);
    expect(selected.selectedCandidateId).toBe(candidate!.id);

    expect(D(selected.film.filmTotal).eq(D(candidate!.filmTotalYen))).toBe(true);
  });

  it("uses selected candidate margins for a gravure result while keeping the digital original basis", () => {
    const digitalMargins = ["0.3", "0.35", "0.4"];
    const gravureMargins = ["0.2", "0.25", "0.3"];
    const input = {
      spec: baseSpec,
      quantity: "50000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      targetMargins: ["0.4", "0.35", "0.3"],
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);
    const candidate = original.recommendationCandidates?.find((item) => item.route === "Y");
    expect(candidate).toBeDefined();

    const selected = calculatePouchCost({
      ...input,
      selectedCandidateId: candidate!.id,
      selectedCandidateTargetMargins: gravureMargins,
    });

    expect(selected.printingMethod).toBe("gravure");
    expect(original.sellingPrices.map((price) => price.margin)).toEqual(digitalMargins);
    expect(selected.sellingPrices.map((price) => price.margin)).toEqual(gravureMargins);
  });

  it("attaches exact server-calculated all-in economics to displayed D/K/Y candidates", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      sizeKey: "tube-50x90",
      skuQuantities: ["50000"],
      skuColorCounts: ["4"],
    };
    const input = {
      spec,
      quantity: "50000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);
    const candidates = original.recommendationCandidates ?? [];

    const digital = candidates.find((candidate) => candidate.route === "D");
    const domestic = candidates.find((candidate) => candidate.route === "Y");
    const korea = candidates.find((candidate) => candidate.route === "K");
    expect(digital).toBeDefined();
    expect(domestic).toBeDefined();
    expect(korea).toBeDefined();

    expect(Number(original.costTotal)).toBeCloseTo(572670.8, 3);
    expect(digital!.copperPlateTotalYen).toBe("0");
    expect(Number(digital!.allInDeltaYen)).toBeCloseTo(
      Number(digital!.allInTotalCostYen) - Number(original.costTotal),
      8,
    );
    expect(domestic!.filmTotalYen).toBe("269416");
    expect(domestic!.copperPlateTotalYen).toBe("120960");
    expect(Number(domestic!.allInTotalCostYen)).toBeCloseTo(549646.8, 3);
    expect(Number(domestic!.allInDeltaYen)).toBeCloseTo(-23024, 8);
    expect(Number(korea!.allInTotalCostYen)).toBeCloseTo(883620.8, 1);
    expect(korea!.adjustedQuantity).toBe("50000");
    expect(korea!.capacityQuantity).toBe("206249");

    for (const candidate of candidates) {
      const selected = calculatePouchCost({ ...input, selectedCandidateId: candidate.id });
      expect(selected.quantity).toBe(candidate.adjustedQuantity);
      expect(selected.copperPlateCost).toBe(candidate.copperPlateTotalYen);
      expect(selected.costTotal).toBe(candidate.allInTotalCostYen);
      expect(selected.totalCostPerPiece).toBe(candidate.allInCostPerPieceYen);
    }
  });

  it("uses adjusted candidate input when replay metadata is absent", () => {
    const input = {
      spec: {
        ...baseSpec,
        sizeKey: "tube-50x90" as const,
        skuQuantities: ["50000"],
        skuColorCounts: ["4"],
      },
      quantity: "50000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const candidate = calculatePouchCost(input).recommendationCandidates
      ?.find((item) => item.route === "D");
    expect(candidate).toBeDefined();
    const { filmOrders: _filmOrders, ...candidateWithoutReplayMetadata } = candidate!;

    const result = calculateSelectedCandidateCore(candidateWithoutReplayMetadata, input);

    expect(result.selectedCandidateId).toBeUndefined();
    expect(result.quantity).toBe(candidate!.adjustedQuantity);
    expect(result.film.skuCosts[0]?.quantity).toBe(candidate!.adjustedQuantity);
  });

  it("orders domestic Y rolls independently for each SKU", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      sizeKey: "tube-50x90",
      skuCount: 2,
      skuQuantities: ["25000", "25000"],
      skuFillMlPerChamber: ["3", "3"],
      skuColorCounts: ["4", "4"],
    };
    const input = {
      spec,
      quantity: "50000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);
    const candidate = original.recommendationCandidates?.find((item) => (
      item.route === "Y" && item.orderLengthM === "3400"
    ));
    expect(candidate).toBeDefined();
    expect(candidate!.materialText).toContain("SKUごと 1700m+1700m");
    expect(candidate!.adjustedSkuQuantities).toEqual(["25000", "25000"]);
    expect(candidate!.sasche?.skuOutputLengthsM).toEqual(["1700", "1700"]);

    const selected = calculatePouchCost({
      ...input,
      selectedCandidateId: candidate!.id,
    });
    expect(selected.film.orderLengthM).toBe("3400");
    expect(D(selected.film.filmTotal).eq(D(candidate!.filmTotalYen))).toBe(true);
  });

  it("keeps three-SKU domestic combinations structurally replayable", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      sizeKey: "tube-50x90",
      skuCount: 3,
      skuQuantities: ["10000", "10000", "10000"],
      skuFillMlPerChamber: ["3", "3", "3"],
      skuColorCounts: ["4", "4", "4"],
    };
    const input = {
      spec,
      quantity: "30000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const original = calculatePouchCost(input);
    expect(original.recommendationCandidates?.length).toBeGreaterThan(0);
    for (const candidate of original.recommendationCandidates ?? []) {
      expect(candidate.adjustedSkuQuantities).toHaveLength(spec.skuCount);
      expect(D(candidate.adjustedSkuQuantities.reduce((total, value) => total.plus(D(value)), D(0))).eq(D(candidate.adjustedQuantity))).toBe(true);
    }
    const domestic = original.recommendationCandidates?.find((candidate) => candidate.route === "Y");
    expect(domestic?.sasche?.skuOutputLengthsM).toHaveLength(3);
  });

  it("preserves asymmetric SKU demand in fixed digital order plans", () => {
    const displayed = buildPrintCandidates(context({
      ...baseSpec,
      sizeKey: "tube-50x90",
      skuCount: 2,
      skuQuantities: ["1000", "46000"],
      skuFillMlPerChamber: ["3", "3"],
      skuColorCounts: ["4", "4"],
    }, "47000"));
    const fulfilling = displayed.find((candidate) => candidate.route === "D" && candidate.isFulfilling);
    expect(fulfilling).toBeDefined();
    expect(fulfilling!.adjustedSkuQuantities).toEqual(["1000", "46000"]);
    expect(D(fulfilling!.adjustedSkuQuantities.reduce((total, value) => total.plus(D(value)), D(0))).eq(D(fulfilling!.adjustedQuantity))).toBe(true);
    expect(fulfilling!.shortagePieces).toBe("0");
    expect(Number(fulfilling!.capacityQuantity)).toBeLessThan(47000);
  });

  it("does not prune the only per-SKU fulfilling domestic combination", () => {
    const displayed = buildPrintCandidates(context({
      ...baseSpec,
      sizeKey: "round-60x80-2",
      skuCount: 3,
      skuQuantities: ["155891", "167758", "146489"],
      skuFillMlPerChamber: ["3", "3", "3"],
      skuColorCounts: ["4", "4", "4"],
    }, "470138"));
    const fulfilling = displayed.find((candidate) => candidate.route === "Y" && candidate.isFulfilling);
    expect(fulfilling).toBeDefined();
    expect(fulfilling!.adjustedSkuQuantities.every((quantity, index) => D(quantity).gte(D([
      "155891", "167758", "146489",
    ][index])))).toBe(true);
  });

  it("uses the small-width Korean tier from pouch width in recommendations", () => {
    const input = {
      spec: { ...baseSpec, skuQuantities: ["250000"], skuColorCounts: ["4"] },
      quantity: "250000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      gravureParameters: defaultGravureRollParameters(),
      recommendationMode: true,
    };
    const candidate = calculatePouchCost(input).recommendationCandidates
      ?.find((item) => item.route === "K");
    expect(candidate).toBeDefined();
    expect(candidate!.orderLengthM).toBe("12000");
    expect(candidate!.gravureRoll?.smallWidthTier).toBe(true);

    const direct = calculateGravureRollCost({
      requiredLengthM: "5972.222222222222222222222222222222222222",
      materialWidthMm: 500,
      pouchWidthMm: 35,
      colors: "4",
      quantity: "250000",
      parameters: defaultGravureRollParameters(),
    });
    expect(D(candidate!.filmTotalYen).toDecimalPlaces(0).toString()).toBe(
      D(direct.customsBaseCostYen).plus(direct.customsCostYen).plus(direct.overseasShippingCostYen)
        .times("1.12")
        .toDecimalPlaces(0)
        .toString(),
    );
  });

  it("allocates Korean SKU order lengths from actual selected patterns", () => {
    const spec: PouchSpec = {
      ...baseSpec,
      colorCount: 4,
      skuCount: 2,
      skuQuantities: ["250000", "550000"],
      skuColorCounts: ["4", "4"],
    };
    const candidate = buildPrintCandidates(context(spec, "800000"))
      .find((item) => item.route === "K" && item.gravureRoll?.smallWidthTier);
    expect(candidate).toBeDefined();
    expect(candidate!.skuPatternCounts).toEqual([1, 2]);
    expect(candidateSkuOrderLengthM(candidate!, 0, "0")).toBe("12000");
    expect(candidateSkuOrderLengthM(candidate!, 1, "0")).toBe("24000");
  });

  it("compares large-lot digital candidates by production-equivalent length", () => {
    const displayed = buildPrintCandidates(context({
      ...baseSpec,
      sizeKey: "tube-35x60",
      skuQuantities: ["60000"],
      skuColorCounts: ["4"],
    }, "60000"));
    const candidate = displayed.find((item) => item.route === "D" && item.isFulfilling);
    expect(candidate).toBeDefined();
    expect(candidate!.orderLengthM).toBe("500");
    expect(candidate!.effectiveLengthM).toBe("900");
    expect(candidate!.surplusLengthM).toBe("0");
    expect(candidate!.shortageLengthM).toBe("100");
  });
});

describe("digital capacity for 3 chambers on a 4-lane web", () => {
  // 오너 사례: 2150m 발주 × 60×80 3연 → 로스 215m를 제외한 유효 1935m,
  // 86mm 피치 × 피치당 1개 = 22,500장 (기존 ×4/3 식은 30,000장을 내놓았다).
  it("does not credit leftover lanes as extra products", () => {
    const size = sizeMaster["round-60x80"];
    const capacity = digitalCapacity(size, D("2150"), D("2150"), defaultParameters, 3);
    expect(capacity.capacityQuantity.toFixed(0)).toBe("22500");
    const twin = digitalCapacity(size, D("2150"), D("2150"), defaultParameters, 2);
    // 2연은 4열에서 피치당 2개이므로 두 배가 된다(기존과 동일).
    expect(twin.capacityQuantity.toFixed(0)).toBe("45000");
  });

  it("never lets a digital candidate claim more products than film pitches", () => {
    const spec: PouchSpec = { ...baseSpec, sizeKey: "round-60x80", connectedChambers: 3, fillingLanes: 3 };
    for (const candidate of buildPrintCandidates(context(spec, "30000"))) {
      if (candidate.route !== "D") continue;
      const orderLength = D(candidate.orderLengthM);
      const loss = Decimal.max(D(defaultParameters.lossMinM), orderLength.times(defaultParameters.lossRate));
      const pitches = orderLength.minus(loss).times(1000).div(86).floor();
      expect(D(candidate.capacityQuantity).lte(pitches)).toBe(true);
    }
  });
});