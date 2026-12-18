import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvedCommission, calculatePouchCost } from "@/lib/calculation";
import { canonicalize } from "@/lib/canonical-json";
import { defaultParameters, defaultProductionSpeedForFillMl, defaultProductionSpeedForSpec, sizeMaster } from "@/lib/constants";
import { normalizeDigitalFilmOrder } from "@/lib/digital-film";
import { defaultGravureRollParameters } from "@/lib/gravure-roll";
import { defaultGravureYSupplierRows } from "@/lib/sasche-gravure";
import type { PouchSpec } from "@/lib/types";

const baseSpec: PouchSpec = {
  sizeKey: "mouthwash-40x145",
  fillMlPerChamber: "30",
  connectedChambers: 2,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 4,
  bulkUnitPrice: "0.37",
  skuCount: 1,
};

describe("bulk calculation", () => {
  it("binds selected gravure hashes to changed unselected candidate economics", () => {
    const spec: PouchSpec = {
      sizeKey: "tube-35x80",
      fillMlPerChamber: "10",
      connectedChambers: 1,
      fillingMethod: "hopper",
      fillingLanes: 4,
      isCustom: false,
      colorCount: 2,
      bulkUnitPrice: "0",
      skuCount: 2,
      skuQuantities: ["500000", "500000"],
      skuNames: ["Serum", "Emulsion"],
      skuFillMlPerChamber: ["10", "20"],
      skuColorCounts: ["2", "3"],
    };
    const recommendationBasis = calculatePouchCost({
      spec,
      quantity: "1000000",
      printingMethod: "gravure",
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.3"],
    });
    const selectedCandidate = recommendationBasis.recommendationCandidates!.find((candidate) => candidate.route === "K")!;
    const selectedCandidateId = selectedCandidate.id;
    const selectedYCandidate = recommendationBasis.recommendationCandidates!.find((candidate) => candidate.route === "Y")!.sasche!;
    const request = {
      spec,
      quantity: "1000000",
      printingMethod: "gravure" as const,
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId,
      selectedCandidateTargetMargins: ["0.3"],
    };
    const yRows = defaultGravureYSupplierRows().map((row) => ({
      ...row,
      effectiveFrom: "2026-01-01",
      effectiveTo: "9999-12-31",
    }));
    const unchanged = calculatePouchCost({ ...request, gravureYRows: yRows });
    const changedRows = structuredClone(yRows);
    const targetRowIndex = changedRows.findIndex((row) => row.webWidthMm === selectedYCandidate.webWidthMm
      && row.laneCount === selectedYCandidate.laneCount
      && row.printTierM === selectedYCandidate.printTierM);
    changedRows[targetRowIndex].supplierUnitPriceYenPerM = "999.99";
    const changed = calculatePouchCost({ ...request, gravureYRows: changedRows });

    expect(unchanged.costTotal).toBe(changed.costTotal);
    expect(unchanged.totalCostPerPiece).toBe(changed.totalCostPerPiece);
    expect(unchanged.film.filmTotal).toBe(changed.film.filmTotal);
    const yBefore = unchanged.recommendationCandidates!.find((candidate) => candidate.route === "Y")!;
    const yAfter = changed.recommendationCandidates!.find((candidate) => candidate.route === "Y")!;
    expect(yBefore.sasche!.filmTotalYen).not.toBe(yAfter.sasche!.filmTotalYen);
    expect(yBefore.allInTotalCostYen).not.toBe(yAfter.allInTotalCostYen);
    expect(unchanged.audit.resultJsonSha256).not.toBe(changed.audit.resultJsonSha256);
  });

  it("binds selected gravure hashes to changed unselected K economics", () => {
    const spec: PouchSpec = {
      sizeKey: "tube-35x80",
      fillMlPerChamber: "10",
      connectedChambers: 1,
      fillingMethod: "hopper",
      fillingLanes: 4,
      isCustom: false,
      colorCount: 2,
      bulkUnitPrice: "0",
      skuCount: 2,
      skuQuantities: ["500000", "500000"],
      skuNames: ["Serum", "Emulsion"],
      skuFillMlPerChamber: ["10", "20"],
      skuColorCounts: ["2", "3"],
    };
    const basis = calculatePouchCost({
      spec,
      quantity: "1000000",
      printingMethod: "gravure",
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.3"],
    });
    const selectedY = basis.recommendationCandidates!.find((candidate) => candidate.route === "Y")!;
    const request = {
      spec,
      quantity: "1000000",
      printingMethod: "gravure" as const,
      targetMargins: ["0.3"],
      recommendationMode: true,
      selectedCandidateId: selectedY.id,
      selectedCandidateTargetMargins: ["0.3"],
    };
    const yRows = defaultGravureYSupplierRows().map((row) => ({
      ...row,
      effectiveFrom: "2026-01-01",
      effectiveTo: "9999-12-31",
    }));
    const unchangedParameters = defaultGravureRollParameters();
    const changedParameters = {
      ...unchangedParameters,
      newCopperPlateUnitPriceYen: (Number(unchangedParameters.newCopperPlateUnitPriceYen) + 12345).toString(),
    };
    const unchanged = calculatePouchCost({ ...request, gravureParameters: unchangedParameters, gravureYRows: yRows });
    const changed = calculatePouchCost({ ...request, gravureParameters: changedParameters, gravureYRows: yRows });
    const kBefore = unchanged.recommendationCandidates!.find((candidate) => candidate.route === "K")!;
    const kAfter = changed.recommendationCandidates!.find((candidate) => candidate.route === "K")!;

    expect(unchanged.costTotal).toBe(changed.costTotal);
    expect(unchanged.totalCostPerPiece).toBe(changed.totalCostPerPiece);
    expect(kBefore.allInTotalCostYen).not.toBe(kAfter.allInTotalCostYen);
    expect(unchanged.audit.resultJsonSha256).not.toBe(changed.audit.resultJsonSha256);
  });

  it("preserves legacy digital recommendation hashes before candidate attachment", () => {
    const request = {
      spec: {
        ...baseSpec,
        sizeKey: "tube-35x80" as const,
        connectedChambers: 1 as const,
        skuQuantities: ["10000"],
        skuColorCounts: ["4"],
      },
      quantity: "10000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      recommendationMode: true,
      targetMargins: ["0.3"],
    };
    const result = calculatePouchCost(request);
    const {
      audit: _audit,
      recommendationCandidates: _candidates,
      selectedCandidateId: _selected,
      ...legacyResult
    } = result;
    void _candidates;
    void _selected;
    const legacyHash = createHash("sha256").update(canonicalize(legacyResult)).digest("hex");
    expect(result.audit.resultJsonSha256).toBe(legacyHash);
  });

  it("derives the machine charge from the documented basis (6.3 機械関連)", () => {
    // (25,000,000÷7 + 10,800×32) ÷ 1,800h = 2,176.126984...（月額賃借料は除外）
    expect(Number(defaultParameters.machineChargePerHour)).toBeCloseTo(2176.126984126984, 10);
  });

  it("uses sellable pouch quantity, chamber multiplication, test fill, and hopper initial charge", () => {
    const result = calculatePouchCost({ spec: baseSpec, quantity: "10000", printingMethod: "digital", parameters: { sellerProfitRate: "0" } });
    expect(result.chamberCount).toBe("20000");
    expect(result.testFillMl).toBe("60000");
    expect(result.bulkUsageMl).toBe("722000");
    expect(result.bulkCost).toBe("267140");
  });

  it("treats 500 test runs as bulk-only filling attempts and excludes them from film cost", () => {
    const result = calculatePouchCost({ spec: baseSpec, quantity: "10000", printingMethod: "digital" });
    expect(result.testFillMl).toBe("60000");
    expect(result.bulkUsageMl).toBe("722000");
    expect(result.costComponents.bulk).toBe("267140");
    // 2連 pouch: each longitudinal pitch yields lanes/connected = 2 sellable
    // pouches, so connected production doubles the single-pouch film demand.
    expect(result.film.filmTotal).toBe("337800");
    expect(result.film.shippingTrips).toBe("2");
  });

  it("changes only initial charge for pressure filling", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, fillingMethod: "pressure" },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(result.initialChargeMl).toBe("8000");
    expect(result.bulkUsageMl).toBe("728000");
  });

  it("calculates bulk per liquid with per-liquid initial charge and test fill", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        chambers: [
          { liquidName: "エッセンスA", fillMl: "10", bulkUnitPrice: "0.37" },
          { liquidName: "ミストB", fillMl: "5", bulkUnitPrice: "0.8" },
        ],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    // A: 10,000×10×1.1 ＋ 初期2,000 ＋ テスト500×4×10 ＝ 132,000ml × 0.37 ＝ 48,840円
    // B: 10,000×5×1.1 ＋ 初期2,000 ＋ テスト500×4×5 ＝ 67,000ml × 0.80 ＝ 53,600円
    expect(result.liquidCount).toBe(2);
    expect(result.liquids[0].liquidName).toBe("エッセンスA");
    expect(result.liquids[0].usageMl).toBe("132000");
    expect(result.liquids[0].costYen).toBe("48840");
    expect(result.liquids[1].liquidName).toBe("ミストB");
    expect(result.liquids[1].usageMl).toBe("67000");
    expect(result.liquids[1].costYen).toBe("53600");
    expect(result.bulkUsageMl).toBe("199000");
    expect(result.bulkCost).toBe("102440");
    expect(result.totalFillMlPerPouch).toBe("15");
    expect(result.chambers).toHaveLength(2);
    // 생산속도는 최대 실 충전량(병목 10ml) 기준: 80枚/分 → 2연 2,400枚/h
    expect(result.baseProductionSpeedPerMinute).toBe("60");
    expect(result.effectiveProductionSpeed).toBe("1800");
  });

  it("charges one initial charge per liquid when a liquid spans multiple chambers", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 4,
        chambers: [
          { liquidName: "A液", fillMl: "10", bulkUnitPrice: "0.37" },
          { liquidName: "A液", fillMl: "8", bulkUnitPrice: "0.37" },
          { liquidName: "B液", fillMl: "5", bulkUnitPrice: "0.8" },
          { liquidName: "B液", fillMl: "5", bulkUnitPrice: "0.8" },
        ],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(result.liquidCount).toBe(2);
    // A液: 10,000×(10+8)×1.1 ＋ 2,000 ＋ 500×4×10 ＝ 220,000ml
    // B液: 10,000×(5+5)×1.1 ＋ 2,000 ＋ 500×4×5 ＝ 122,000ml
    expect(result.liquids[0].usageMl).toBe("220000");
    expect(result.liquids[1].usageMl).toBe("122000");
    expect(result.totalFillMlPerPouch).toBe("28");
  });

  it("rejects a chamber composition whose length differs from the connected chambers", () => {
    expect(() => calculatePouchCost({
      spec: { ...baseSpec, connectedChambers: 2, chambers: [{ liquidName: "A", fillMl: "3" }] },
      quantity: "10000",
      printingMethod: "digital",
    })).toThrow();
  });
});

describe("digital film", () => {
  it("uses the fill-volume based default production speed", () => {
    expect(defaultProductionSpeedForFillMl(1)).toBe(120);
    expect(defaultProductionSpeedForFillMl(1.99)).toBe(120);
    expect(defaultProductionSpeedForFillMl(2)).toBe(120);
    expect(defaultProductionSpeedForFillMl(2.5)).toBe(100);
    expect(defaultProductionSpeedForFillMl(3)).toBe(100);
    expect(defaultProductionSpeedForFillMl(4)).toBe(100);
    expect(defaultProductionSpeedForFillMl(4.1)).toBe(80);
    expect(defaultProductionSpeedForFillMl(8)).toBe(80);
  });

  it("uses 60/min only for the 40x145 mouthwash size", () => {
    expect(defaultProductionSpeedForSpec({
      sizeKey: "mouthwash-40x145",
      fillMlPerChamber: "30",
    })).toBe(60);
    expect(defaultProductionSpeedForSpec({
      sizeKey: "tube-50x90",
      fillMlPerChamber: "30",
    })).toBe(80);
  });

  it("scales effective production speed by connected chambers regardless of filling lanes", () => {
    const single = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 1 }, quantity: "10000", printingMethod: "digital" });
    const twin = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 2 }, quantity: "10000", printingMethod: "digital" });
    const tripleThreeLanes = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 3, fillingLanes: 3 }, quantity: "10000", printingMethod: "digital" });
    const tripleFourLanes = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 3, fillingLanes: 4 }, quantity: "10000", printingMethod: "digital" });
    const quad = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 4 }, quantity: "10000", printingMethod: "digital" });
    expect(single.baseProductionSpeedPerMinute).toBe("60");
    expect(single.effectiveProductionSpeed).toBe("3600");
    expect(twin.effectiveProductionSpeed).toBe("1800");
    // 機械は3列でも4列でも1回に1個の製品しか作れないため、3連と4連の速度は同じ。
    expect(tripleThreeLanes.effectiveProductionSpeed).toBe("900");
    expect(tripleFourLanes.effectiveProductionSpeed).toBe("900");
    expect(tripleThreeLanes.effectiveProductionSpeed).toBe(tripleFourLanes.effectiveProductionSpeed);
    expect(quad.effectiveProductionSpeed).toBe("900");
    expect(tripleFourLanes.effectiveProductionSpeed).toBe(quad.effectiveProductionSpeed);
    expect(Number(twin.variableProcessingPerPiece)).toBeGreaterThan(Number(single.variableProcessingPerPiece));
    expect(Number(quad.variableProcessingPerPiece)).toBeGreaterThan(Number(twin.variableProcessingPerPiece));
  });

  it("runs the machine for the loss-inclusive quantity when computing production time", () => {
    const result = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 1 }, quantity: "10000", printingMethod: "digital" });
    expect(Number(result.productionRunQuantity)).toBeCloseTo(10000 / 0.9, 6);
    expect(Number(result.productionHours)).toBeCloseTo(10000 / 0.9 / 3600, 6);
    expect(Number(result.inspectionHours)).toBeCloseTo(10000 / 0.9 / 1500, 6);
  });

  it("inspects every chamber so inspection time scales with connected chambers", () => {
    const single = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 1 }, quantity: "10000", printingMethod: "digital" });
    const twin = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 2 }, quantity: "10000", printingMethod: "digital" });
    const triple = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 3, fillingLanes: 3 }, quantity: "10000", printingMethod: "digital" });
    expect(Number(single.inspectionHours)).toBeCloseTo(10000 / 0.9 / 1500, 6);
    expect(Number(twin.inspectionHours)).toBeCloseTo((10000 / 0.9) * 2 / 1500, 6);
    expect(Number(triple.inspectionHours)).toBeCloseTo((10000 / 0.9) * 3 / 1500, 6);
  });

  it("exposes a 1連 filling-cost basis and connected surcharge rates for quotation pricing", () => {
    const single = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 1 }, quantity: "10000", printingMethod: "digital" });
    const twin = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 2 }, quantity: "10000", printingMethod: "digital" });
    const triple = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 3, fillingLanes: 3 }, quantity: "10000", printingMethod: "digital" });
    const quad = calculatePouchCost({ spec: { ...baseSpec, connectedChambers: 4 }, quantity: "10000", printingMethod: "digital" });
    const organicSingleFillingPerPiece = (
      Number(single.costPerPieceComponents.bulk)
      + Number(single.costPerPieceComponents.variableProcessing)
      + Number(single.costPerPieceComponents.fixedLot)
    );
    // 구성 요소별 1자리 올림과 1연 기준 원가의 1자리 올림은 최대 0.2엔까지 차이날 수 있다.
    expect(Math.abs(Number(single.singleConnectedFillingCostPerPiece) - organicSingleFillingPerPiece)).toBeLessThanOrEqual(0.3);
    expect(single.connectedFillingSurchargeRate).toBe("0");
    expect(twin.connectedFillingSurchargeRate).toBe("0.2");
    expect(triple.connectedFillingSurchargeRate).toBe("0.8");
    expect(quad.connectedFillingSurchargeRate).toBe("0.8");
  });

  it("requires parallel SKU count so film length is multiplied by the count", () => {
    const result = calculatePouchCost({ spec: { ...baseSpec, skuCount: 2, skuQuantities: ["5000", "5000"] }, quantity: "10000", printingMethod: "digital" });
    expect(Number(result.film.requiredLengthM)).toBeCloseTo(838.8888888888889, 10);
    expect(result.film.skuCosts).toHaveLength(2);
    expect(result.film.orderLengthM).toBe("1000");
    expect(result.film.orderAdjustment).toBe("none");
    expect(result.film.shippingTrips).toBe("2");
  });

  it("calculates bulk usage for each SKU without averaging different fills", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["4000", "6000"],
        skuNames: ["SKU-A", "SKU-B"],
        skuFillMlPerChamber: ["20", "30"],
        skuBulkUnitPrices: ["0.37", "0.37"],
      skuBulkNames: [" shampoo  A ", "ＳＨＡＭＰＯＯ　ａ"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });

    expect(result.bulkUsageBySku.map((usage) => usage.name)).toEqual(["SKU-A", "SKU-B"]);
    expect(result.bulkUsageBySku.map((usage) => usage.usageMl)).toEqual(["238000", "396000"]);
    expect(result.bulkUsageBySku.map((usage) => usage.initialChargeMl)).toEqual(["2000", "0"]);
    expect(result.bulkUsageBySku.map((usage) => usage.testFillMl)).toEqual(["60000", "0"]);
    expect(result.bulkUsageMl).toBe("634000");
    expect(result.bulkCost).toBe("234580");
  });

  it("keeps legacy multi-SKU records without SKU quantities calculable", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuNames: ["SKU-A", "SKU-B"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(result.bulkUsageBySku.map((usage) => usage.quantity)).toEqual(["5000", "5000"]);
    expect(result.bulkUsageBySku).toHaveLength(2);
    expect(result.bulkUsageMl).toBe("722000");
  });

  it("matches the pre-per-SKU bulk result for legacy records without SKU quantities", () => {
    const legacy = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuNames: ["SKU-A", "SKU-B"],
        skuFillMlPerChamber: ["20", "30"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    const explicit = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuNames: ["SKU-A", "SKU-B"],
        skuFillMlPerChamber: ["30", "30"],
        skuBulkNames: ["バルク", "バルク"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(legacy.bulkUsageMl).toBe("722000");
    expect(legacy.bulkCost).toBe("267140");
    expect(legacy.bulkUsageMl).toBe(explicit.bulkUsageMl);
    expect(legacy.bulkCost).toBe(explicit.bulkCost);
  });

  it("rejects non-string bulk names before calculation", () => {
    expect(() => calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuBulkNames: [0, 1],
      } as never,
      quantity: "10000",
      printingMethod: "digital",
    })).toThrow("invalid_sku_bulk_names");

    expect(() => calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        skuCount: 1,
        skuQuantities: ["10000"],
        skuBulkRoomNames: [[1, 2]],
      } as never,
      quantity: "10000",
      printingMethod: "digital",
    })).toThrow("invalid_sku_bulk_names");
  });

  it("reports per-SKU chamber names for chambered multi-SKU quotes", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuChambers: [
          [
            { liquidName: "Serum A", fillMl: "10", bulkUnitPrice: "1" },
            { liquidName: "Water B", fillMl: "30", bulkUnitPrice: "0.1" },
          ],
          [
            { liquidName: "Oil C", fillMl: "10", bulkUnitPrice: "0.8" },
            { liquidName: "Water B", fillMl: "30", bulkUnitPrice: "0.1" },
          ],
        ],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(result.chambersBySku?.[0]?.map((chamber) => chamber.liquidName)).toEqual(["Serum A", "Water B"]);
    expect(result.chambersBySku?.[1]?.map((chamber) => chamber.liquidName)).toEqual(["Oil C", "Water B"]);
  });

  it("keeps legacy filling notation and totals for SKUs without explicit chambers", () => {
    const sharedSpec = {
      ...baseSpec,
      connectedChambers: 2 as const,
      skuCount: 2,
      skuQuantities: ["5000", "5000"],
      skuNames: ["SKU-A", "SKU-B"],
      skuFillMlPerChamber: ["30", "30"],
    };
    const withoutRooms = calculatePouchCost({
      spec: sharedSpec,
      quantity: "10000",
      printingMethod: "digital",
    });
    const withRooms = calculatePouchCost({
      spec: {
        ...sharedSpec,
        skuChambers: [
          [
            { liquidName: "Base gel", fillMl: "30", bulkUnitPrice: "0.37" },
            { liquidName: "Base gel", fillMl: "30", bulkUnitPrice: "0.37" },
          ],
          [
            { liquidName: "Base gel", fillMl: "30", bulkUnitPrice: "0.37" },
            { liquidName: "Base gel", fillMl: "30", bulkUnitPrice: "0.37" },
          ],
        ],
      },
      quantity: "10000",
      printingMethod: "digital",
    });

    expect(withoutRooms.chambersBySku).toEqual([[], []]);
    expect(withRooms.chambersBySku?.map((chambers) => chambers.map((chamber) => chamber.liquidName)))
      .toEqual([["Base gel", "Base gel"], ["Base gel", "Base gel"]]);
    expect(withRooms.bulkUsageMl).toBe(withoutRooms.bulkUsageMl);
    expect(withRooms.bulkCost).toBe(withoutRooms.bulkCost);
    expect(withRooms.bulkCostPerPiece).toBe(withoutRooms.bulkCostPerPiece);
    expect(withRooms.costTotal).toBe(withoutRooms.costTotal);
    expect(withRooms.costComponents).toEqual(withoutRooms.costComponents);
  });

  it("uses SKU-to-room bulk names without indexing a SKU name by room", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        chambers: [
          { liquidName: "Serum", fillMl: "10", bulkUnitPrice: "1" },
          { liquidName: "Water", fillMl: "30", bulkUnitPrice: "0.1" },
        ],
        skuCount: 1,
        skuQuantities: ["10000"],
        skuBulkNames: ["充填物1"],
        skuBulkRoomNames: [["Serum A", "Water B"]],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(result.liquids.map((liquid) => liquid.liquidName)).toEqual(["Serum A", "Water B"]);
    expect(result.liquidCount).toBe(2);
  });

  it("names unnamed chambers by room number and keeps all-empty simple SKUs as one liquid", () => {
    const chambers = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        skuCount: 1,
        skuQuantities: ["10000"],
        skuChambers: [[
          { liquidName: "", fillMl: "10", bulkUnitPrice: "1" },
          { liquidName: "", fillMl: "30", bulkUnitPrice: "0.1" },
        ]],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(chambers.liquids.map((liquid) => liquid.liquidName)).toEqual(["室1", "室2"]);
    expect(chambers.liquidCount).toBe(2);

    const simple = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuBulkNames: ["", ""],
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(simple.liquids).toHaveLength(1);
    expect(simple.liquids[0]?.liquidName).toBe("バルク");
  });

  it("uses chamber volume weighting when multiple SKUs share chamber liquids", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        connectedChambers: 2,
        fillMlPerChamber: "30",
        bulkUnitPrice: "0.37",
        chambers: [
          { liquidName: "エッセンスA", fillMl: "10", bulkUnitPrice: "1.0" },
          { liquidName: "エッセンスB", fillMl: "30", bulkUnitPrice: "0.1" },
        ],
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuNames: ["SKU-A", "SKU-B"],
        skuFillMlPerChamber: ["30", "30"],
        skuColorCounts: ["1", "1"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });

    expect(result.bulkUsageBySku.map((usage) => usage.usageMl)).toEqual(["304000", "220000"]);
    expect(result.bulkUsageBySku.map((usage) => usage.initialChargeMl)).toEqual(["4000", "0"]);
    expect(result.bulkUsageBySku.map((usage) => usage.testFillMl)).toEqual(["80000", "0"]);
    expect(result.bulkUsageMl).toBe("524000");
    expect(result.bulkCost).toBe("171200");
  });

  it("adds setup overhead separately when SKU bulk liquids differ", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuNames: ["SKU-A", "SKU-B"],
        skuFillMlPerChamber: ["30", "30"],
        skuBulkUnitPrices: ["0.37", "0.50"],
      skuBulkNames: ["Shampoo", "Conditioner"],
      },
      quantity: "10000",
      printingMethod: "digital",
    });

    expect(result.bulkUsageBySku.map((usage) => usage.usageMl)).toEqual(["392000", "392000"]);
    expect(result.bulkUsageBySku.map((usage) => usage.initialChargeMl)).toEqual(["2000", "2000"]);
    expect(result.bulkUsageBySku.map((usage) => usage.testFillMl)).toEqual(["60000", "60000"]);
    expect(result.bulkUsageMl).toBe("784000");
    expect(result.bulkCost).toBe("341040");
  });

  it("divides film capacity by connected chambers for sellable pouches", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        sizeKey: "round-60x120",
        connectedChambers: 2,
        skuCount: 1,
      },
      quantity: "50000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });

    expect(Number(result.film.requiredLengthM)).toBeCloseTo(3500, 8);
    expect(result.film.orderLengthM).toBe("3500");
    expect(result.film.actualQuantity).toBe("50000");
    expect(result.film.pricingQuantity).toBe("50000");
  });
});

describe("commercial calculation", () => {
  it("does not add seller profit again to digital film prices", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, isCustom: true, customWidthMm: "40", customLengthMm: "145" },
      quantity: "7",
      printingMethod: "digital",
    });

    expect(result.sellerProfitRate).toBe("0");
    expect(Number(result.sellerProfitBaseCost)).toBe(0);
    expect(Number(result.sellerProfitCost)).toBe(0);
    expect(Number(result.costComponents.film)).toBeCloseTo(Number(result.film.filmTotal), 8);
    const displayedComponentTotal = Object.values(result.costComponents)
      .reduce((total, value) => total + Number(value), 0);
    expect(displayedComponentTotal).toBeCloseTo(Number(result.costTotal), 8);
    expect(result.audit.componentReconciliationDifference).toBe("0");
  });

  it("adds custom charge once and reconciles components exactly", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, isCustom: true, customWidthMm: "40", customLengthMm: "145" },
      quantity: "7",
      printingMethod: "digital",
    });
    expect(result.customCharge).toBe("285400");
    expect(result.audit.componentReconciliationDifference).toBe("0");
    expect(result.film.orderLengthM).toBe("500");
    expect(result.film.orderAdjustment).toBe("minimum_total_allocation");
  });

  it("calculates approved-only commission from tax-exclusive sales", () => {
    expect(approvedCommission("1000000", "approved").commissionAmount).toBe("200000");
    expect(approvedCommission("1000000", "sent").commissionAmount).toBeNull();
  });
});

describe("multi-SKU film aggregation", () => {
  it("uses size-specific pitch additions", () => {
    expect(sizeMaster["round-50x60"].pitchAddMm).toBe("6");
    expect(sizeMaster["mouthwash-40x145"].pitchAddMm).toBe("6");
  });

  it("keeps identical SKU identifiers independently priced while auto-raising production minimums", () => {
    const normalized = normalizeDigitalFilmOrder(
      [
        { skuCode: "DUP", requiredLengthM: "183.3333333333333333333333333" },
        { skuCode: "DUP", requiredLengthM: "183.3333333333333333333333333" },
      ],
      defaultParameters,
    );
    expect(normalized.adjustment).toBe("minimum_sku_allocation");
    expect(normalized.orders.map((sku) => sku.orderLengthM)).toEqual(["300", "300"]);
  });

  it("bases shipping trips on production-equivalent film length and applies customs per trip", () => {
      const result = calculatePouchCost({
        spec: {
          ...baseSpec,
          sizeKey: "round-50x60",
          connectedChambers: 1,
          skuCount: 2,
          skuQuantities: ["5000", "5000"],
      },
      quantity: "10000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });

    expect(Number(result.film.requiredLengthM)).toBeCloseTo(183.3333333333333, 10);
    expect(Number(result.film.skuCosts[0].requiredLengthM)).toBeCloseTo(91.6666666666667, 10);
    expect(Number(result.film.skuCosts[1].requiredLengthM)).toBeCloseTo(91.6666666666667, 10);
    expect(Number(result.film.requiredLengthM)).toBeCloseTo(183.3333333333333, 10);
    expect(result.film.orderLengthM).toBe("600");
    expect(result.film.orderAdjustment).toBe("minimum_sku_allocation");
    expect(result.film.domesticShipping).toBe("4000");
    expect(result.film.overseasShipping).toBe("32000");
    expect(result.film.customs).toBe("400");
    expect(result.film.filmTotal).toBe("233200");
  });

  it("switches 35mm sizes to 736mm 2x production with 571-740mm pricing above 900m", () => {
    // 必要長 1100m > 900m → 2倍生産: 実発注 = max(500, ceil100(1100/2)) = 600m, 検討 1200m
    // ロス 120m, 有効 1080m, 数量 floor(1080000/66)×4 = 65,454 → 65,000
    // 単価 = 571〜740mm・500m帯 365円/m × 600m = 219,000円（Excel検討1200行と一致）
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "tube-35x60", connectedChambers: 1, skuCount: 1 },
      quantity: "60000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });
    expect(result.film.orderLengthM).toBe("600");
    expect(result.film.skuCosts[0].multiplier).toBe(2);
    expect(result.film.skuCosts[0].consideredLengthM).toBe("1200");
    expect(result.film.skuCosts[0].appliedBand).toBe("571to740");
    expect(Number(result.film.lossM)).toBeCloseTo(120, 6);
    expect(result.film.pricingQuantity).toBe("65000");
    expect(result.film.unitPrice).toBe("365");
    expect(result.film.filmBaseCost).toBe("219000");
  });

  it("serializes priced film costs for every digital SKU", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-50x60", connectedChambers: 1, skuCount: 2, skuQuantities: ["5000", "5000"] },
      quantity: "10000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });
    expect(result.film.skuCosts.map((sku) => sku.filmCost)).toEqual(["98400", "98400"]);
    expect(result.film.skuCosts.reduce((total, sku) => total + Number(sku.filmCost), 0)).toBe(Number(result.film.filmBaseCost));
  });

  it("does not grow a normalized digital order for requested quantity", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "tube-35x60", connectedChambers: 1, skuCount: 1 },
      quantity: "25455",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });
    expect(Number(result.film.actualQuantity)).toBe(25454);
    expect(result.film.orderLengthM).toBe("500");
  });

  it("keeps 35mm sizes on 356mm single production at or below 900m", () => {
    // 必要長 ≈ 366.7m ≤ 900m → 1倍生産: 最小発注500m（合計最低適用）, 単価 570mm以下 328円/m
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "tube-35x60", connectedChambers: 1, skuCount: 1 },
      quantity: "20000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });
    expect(result.film.orderLengthM).toBe("500");
    expect(result.film.skuCosts[0].multiplier).toBe(1);
    expect(result.film.skuCosts[0].appliedBand).toBe("lte570");
    expect(result.film.unitPrice).toBe("328");
  });

  it("aggregates rounded SKU order lengths, losses, and priceable quantities", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, skuCount: 2, skuQuantities: ["500", "500"] },
      quantity: "1000",
      printingMethod: "digital",
    });
    expect(result.film.orderLengthM).toBe("600");
    expect(result.film.orderAdjustment).toBe("minimum_sku_allocation");
    expect(result.film.pricingQuantity).toBe("5000");
    expect(result.audit.componentReconciliationDifference).toBe("0");
  });

  it("keeps print color count as reference metadata that does not change film pricing", () => {
    const spec = { ...baseSpec, skuCount: 1 };
    const fourColors = calculatePouchCost({ spec: { ...spec, colorCount: 4 }, quantity: "10000", printingMethod: "digital", parameters: { sellerProfitRate: "0" } });
    const eightColors = calculatePouchCost({ spec: { ...spec, colorCount: 8 }, quantity: "10000", printingMethod: "digital", parameters: { sellerProfitRate: "0" } });
    expect(fourColors.film.filmBaseCost).toBe("295200");
    expect(eightColors.film.filmBaseCost).toBe("295200");
    expect(fourColors.audit.inputJsonSha256).not.toBe(eightColors.audit.inputJsonSha256);
  });

  it("applies the common film unit price and reports fallback mode", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, skuCount: 1 },
      quantity: "10000",
      printingMethod: "digital",
      parameters: { sellerProfitRate: "0" },
    });
    expect(result.audit.digitalFilmPriceMode).toBe("common_fallback");
    expect(result.film.unitPrice).toBe("328");
    expect(result.film.filmBaseCost).toBe("295200");
  });
});

describe("gravure roll integration", () => {
  it("selects the cheapest valid Sasche supplier candidate within the width tolerance", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-60x80", connectedChambers: 1, colorCount: 2 },
      quantity: "10000",
      printingMethod: "gravure",
    });

    expect(result.gravurePricingMode).toBe("sasche");
    expect(result.gravure?.pricingMode).toBe("sasche");
    expect(result.sasche?.webWidthMm).toBe(556);
    expect(result.sasche?.laneCount).toBe(1);
    expect(result.sasche?.printTierM).toBe(2000);
    expect(result.film.orderLengthM).toBe("1700");
    expect(result.costComponents.film).toBe(
      (1700 * 160.8 * 1.12).toFixed(0),
    );
    expect(Number(result.copperPlateCost)).toBeGreaterThan(0);
  });

  it("supports Sasche film without printing colors and omits copper plates", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-50x80", connectedChambers: 1, colorCount: 0 },
      quantity: "10000",
      printingMethod: "gravure",
    });

    expect(result.gravurePricingMode).toBe("sasche");
    expect(result.gravure?.copperPlateCount).toBe(0);
    expect(result.gravure?.copperPlateUnitPriceYen).toBe("0");
    expect(result.gravure?.copperPlateCostYen).toBe("0");
    expect(result.copperPlateCost).toBe("0");
    expect(Number(result.film.filmTotal)).toBeGreaterThan(0);
  });

  it("does not automatically select a physically short domestic gravure roll", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "tube-35x80", connectedChambers: 1, colorCount: 4 },
      quantity: "80000",
      printingMethod: "gravure",
    });

    expect(result.sasche?.outputLengthM).toBe("3400");
    expect(Number(result.film.requiredLengthM)).toBeLessThanOrEqual(Number(result.film.effectiveLengthM));
  });

  it("replaces only film cost, keeps processing unchanged, and separates copper plates", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "mouthwash-40x145", connectedChambers: 1 },
      quantity: "10000",
      printingMethod: "gravure",
    });

    expect(result.gravurePricingMode).toBe("sasche");
    expect(result.sasche?.webWidthMm).toBe(356);
    expect(result.sasche?.laneCount).toBe(1);
    expect(result.sasche?.printTierM).toBe(2000);
    expect(result.film.orderLengthM).toBe("1700");
    expect(result.film.lossM).toBe("1280.555555555555555555555555555555555556");
    expect(result.film.shippingTrips).toBe("0");
    expect(result.film.overseasShipping).toBe("0");
    expect(result.film.customs).toBe("0");
    const yenRoundedFilmTotal = 268464;
    expect(Number(result.film.filmTotal)).toBe(yenRoundedFilmTotal);
    expect(Number(result.film.filmTotal) % 1).toBe(0);
    expect(Number(result.gravure?.manufacturerMarginCostYen)).toBe(0);
    expect(Number(result.film.overseasShipping)).toBe(0);
    expect(Number(result.copperPlateCost)).toBeGreaterThan(0);
    expect(result.costComponents.copperPlate).toBe(result.copperPlateCost);
    expect(result.sellerProfitRate).toBe("0");
    expect(result.sellerProfitCost).toBe("0");
    expect(result.costComponents.film).toBe(yenRoundedFilmTotal.toString());
    expect(result.costPerPieceComponents.copperPlate).toBe(result.copperPlateCostPerPiece);
    expect(result.audit.componentReconciliationDifference).toBe("0");

    const componentTotal = Object.values(result.costComponents).reduce((total, value) => total + Number(value), 0);
    expect(componentTotal).toBeCloseTo(Number(result.costTotal), 8);
  });

  it("uses SKU-specific color counts when calculating gravure printing cost", () => {
    const sameColors = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuFillMlPerChamber: ["30", "30"],
        skuColorCounts: ["4", "4"],
      },
      quantity: "10000",
      printingMethod: "gravure",
    });
    const skuColors = calculatePouchCost({
      spec: {
        ...sameSpec(),
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuFillMlPerChamber: ["30", "30"],
        skuColorCounts: ["2", "6"],
      },
      quantity: "10000",
      printingMethod: "gravure",
    });

    expect(Number(skuColors.gravure?.printingCostYen)).toBeCloseTo(Number(sameColors.gravure?.printingCostYen), 8);
  });

  it("counts copper plates for every SKU color when SKU color counts differ", () => {
    const result = calculatePouchCost({
      spec: {
        ...baseSpec,
        skuCount: 2,
        skuQuantities: ["5000", "5000"],
        skuColorCounts: ["2", "3"],
      },
      quantity: "10000",
      printingMethod: "gravure",
    });

    expect(result.gravure?.copperPlateCount).toBe(5);
    expect(Number(result.copperPlateCost)).toBe(145600);
  });

  it("reports one-pattern delivery length separately from the multi-pattern total", () => {
    const requestSpec: PouchSpec = {
      ...baseSpec,
      sizeKey: "tube-35x80",
      connectedChambers: 1,
      colorCount: 4,
      skuCount: 1,
      skuQuantities: ["500000"],
      skuColorCounts: ["4"],
    };
    const request = {
      spec: requestSpec,
      quantity: "500000",
      printingMethod: "digital" as const,
      parameters: defaultParameters,
      recommendationMode: true,
      targetMargins: ["0.3", "0.25", "0.2"],
    };
    const candidate = calculatePouchCost(request).recommendationCandidates
      ?.find((item) => item.route === "K" && item.gravureRoll?.smallWidthTier);
    expect(candidate).toBeDefined();
    expect(candidate!.gravureRoll?.orderPatternCount).toBe(2);

    const selected = calculatePouchCost({
      ...request,
      selectedCandidateId: candidate!.id,
      selectedCandidateTargetMargins: request.targetMargins,
    });
    expect(selected.orderPatternCount).toBe(2);
    expect(selected.deliverablePatternLengthM).toBe("11000");
    expect(Number(selected.film.effectiveLengthM)).toBe(22000);
    expect(Number(selected.film.orderLengthM)).toBe(24000);
  });
});

describe("digital recommendation provenance", () => {
  const requestSpec: PouchSpec = {
    sizeKey: "tube-50x90",
    fillMlPerChamber: "3",
    connectedChambers: 1,
    fillingMethod: "hopper",
    fillingLanes: 4,
    isCustom: false,
    colorCount: 4,
    bulkUnitPrice: "0",
    skuCount: 1,
    skuQuantities: ["50000"],
    skuColorCounts: ["4"],
  };
  const basisRequest = {
    spec: requestSpec,
    quantity: "50000",
    printingMethod: "digital" as const,
    recommendationMode: true,
    selectedCandidateId: "",
    selectedCandidateTargetMargins: ["0.3", "0.35", "0.4"],
  };

  it("keeps a digital input basis reproducible when server Y masters augment candidates", () => {
    const withServerMasters = calculatePouchCost({
      ...basisRequest,
      gravureParameters: defaultGravureRollParameters(),
      gravureYRows: defaultGravureYSupplierRows().map((row) => ({
        ...row,
        effectiveFrom: "2026-01-01",
        effectiveTo: "9999-12-31",
      })),
    });
    const retainedRequest = calculatePouchCost({
      ...basisRequest,
      gravureParameters: defaultGravureRollParameters(),
    });

    expect(retainedRequest.audit.calculationVersion)
      .toBe(withServerMasters.audit.calculationVersion);
    expect(retainedRequest.audit.resultJsonSha256)
      .toBe(withServerMasters.audit.resultJsonSha256);
  });

  it("keeps a selected digital plan reproducible when server Y masters augment candidates", () => {
    const serverYRows = defaultGravureYSupplierRows().map((row) => ({
      ...row,
      effectiveFrom: "2026-01-01",
      effectiveTo: "9999-12-31",
    }));
    const serverRequest = {
      ...basisRequest,
      gravureParameters: defaultGravureRollParameters(),
      gravureYRows: serverYRows,
    };
    const candidateId = calculatePouchCost(serverRequest)
      .recommendationCandidates!.find((candidate) => candidate.route === "D")!.id;
    const selectedRequest = {
      ...basisRequest,
      selectedCandidateId: candidateId,
      selectedCandidateTargetMargins: ["0.2", "0.25", "0.3"],
    };
    const withServerMasters = calculatePouchCost({
      ...selectedRequest,
      gravureParameters: defaultGravureRollParameters(),
      gravureYRows: serverYRows,
    });
    const retainedRequest = calculatePouchCost({
      ...selectedRequest,
      gravureParameters: defaultGravureRollParameters(),
    });

    expect(retainedRequest.audit.calculationVersion)
      .toBe(withServerMasters.audit.calculationVersion);
    expect(retainedRequest.audit.resultJsonSha256)
      .toBe(withServerMasters.audit.resultJsonSha256);
  });
});

function sameSpec() {
  return {
    ...baseSpec,
    skuCount: 2,
    skuQuantities: ["5000", "5000"],
    skuFillMlPerChamber: ["30", "30"],
    skuColorCounts: ["4", "4"],
  };
}


describe("3-connected pouch film capacity on a 4-lane web", () => {
  // 오너 사례(2026-12-18): 60×80 3연. 피치 86mm, 4열 원단에서 피치당 완성 제품은 1개.
  // 22,500개 필요 길이 = 22500 × 86 ÷ 1000 ÷ (1-0.10) = 2150m.
  // 발주 2150m의 제작 가능 수 = (2150-215)m ÷ 86mm × 1 = 22,500장.
  // (기존 코드는 ×4/3 배율로 30,000장을 내놓았다.)
  it("caps capacity at one sellable pouch per pitch for 3 chambers on 4 lanes", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-60x80", connectedChambers: 3, fillingLanes: 3 },
      quantity: "22500",
      printingMethod: "digital",
    });
    expect(result.film.requiredLengthM).toBe("2150");
    // 발주는 100m 단위 올림: 2150m → 2200m. 유효 1980m ÷ 86mm = 23,023장.
    expect(result.film.orderLengthM).toBe("2200");
    expect(result.film.actualQuantity).toBe("23023");
    expect(result.film.pricingQuantity).toBe("23000");
  });

  it("makes two 2連 pouches per pitch on the dedicated 60×80 2連 master", () => {
    // 오너 답(12/18): 60×80 2연은 한 번에 2개. 필요 = 10,000×86÷2000÷0.9 = 477.78m → 발주 500m.
    // 제작 가능 = (500−80)m ÷ 86mm × 2 = 9,767장(기존 식 4,883장의 2배).
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-60x80-2", connectedChambers: 2, fillingLanes: 2 },
      quantity: "10000",
      printingMethod: "digital",
    });
    expect(Number(result.film.requiredLengthM)).toBeCloseTo(477.7777778, 4);
    expect(result.film.orderLengthM).toBe("500");
    expect(result.film.actualQuantity).toBe("9767");
    expect(result.film.pricingQuantity).toBe("9500");
  });

  it("charges one pitch per pouch on the dedicated 3連 master", () => {
    const result = calculatePouchCost({
      spec: { ...baseSpec, sizeKey: "round-70x120", connectedChambers: 3, fillingLanes: 3 },
      quantity: "20000",
      printingMethod: "digital",
    });
    expect(Number(result.film.requiredLengthM)).toBeCloseTo(2800, 6);
    expect(result.film.orderLengthM).toBe("2800");
  });
});