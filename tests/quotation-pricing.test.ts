import { describe, expect, it } from "vitest";
import { calculatePouchCost } from "@/lib/calculation";
import { CONNECTED_FILLING_SURCHARGE, defaultParameters } from "@/lib/constants";
import { defaultGravureRollParameters } from "@/lib/gravure-roll";
import { allocateGravureSales, BULK_SELLING_MARKUP, calculateAutomaticQuotation, calculateCopperQuotation, calculateCustomQuotationTotal, clampGravureFilmMeterUnit, COPPER_SELLING_MARKUP, GRAVURE_MARGIN_TOLERANCE } from "@/lib/quotation-pricing";
import { D, Decimal } from "@/lib/decimal";
import type { PouchSpec } from "@/lib/types";

describe("automatic quotation pricing", () => {
  it("clamps gravure film meter unit into the 100-200 yen band", () => {
    expect(clampGravureFilmMeterUnit(D("50")).toString()).toBe("100");
    expect(clampGravureFilmMeterUnit(D("150")).toString()).toBe("150");
    expect(clampGravureFilmMeterUnit(D("300")).toString()).toBe("200");
  });

  it("raises the gravure presentation floor above film master cost", () => {
    const costPerMeter = D("187.5");
    expect(clampGravureFilmMeterUnit(D("170"), costPerMeter).toString()).toBe("187.5");
    expect(D(clampGravureFilmMeterUnit(D("200"), costPerMeter)).gte(costPerMeter)).toBe(true);
  });

  it("carries a selected gravure candidate's film basis into quotation lines", () => {
    const input = {
      spec: {
        sizeKey: "tube-50x90" as const, fillMlPerChamber: "3", connectedChambers: 1 as const,
        fillingMethod: "hopper" as const, fillingLanes: 4, isCustom: false,
        colorCount: 4, bulkUnitPrice: "0", skuCount: 1,
      },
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

    const selected = calculatePouchCost({ ...input, selectedCandidateId: candidate!.id });
    const quote = calculateAutomaticQuotation(selected, "0.3");

    expect(selected.printingMethod).toBe("gravure");
    expect(D(selected.costComponents.film).eq(candidate!.filmTotalYen)).toBe(true);
    expect(D(selected.film.unitPrice).eq(candidate!.includedUnitPricePerM)).toBe(true);
    expect(quote).not.toBeNull();
    expect(quote!.filmCostPerPiece.eq(D(selected.costPerPieceComponents.film))).toBe(true);
    expect(quote!.filmOrderLength.eq(D(candidate!.orderLengthM))).toBe(true);
    // ①+②+③の実利益率が目標30%〜30.1%に収まるよう、フィルムm単価は帯内で0.1円刻みに調整される。
    const filmUnit = D(quote!.display.filmUnit);
    expect(filmUnit.gte(100) && filmUnit.lte(200)).toBe(true);
    expect(D(quote!.display.filmAmount).eq(filmUnit.times(quote!.filmOrderLength).toDecimalPlaces(0, Decimal.ROUND_HALF_UP))).toBe(true);
    expect(quote!.gravureMargin!.actualMargin.gte("0.3")).toBe(true);
    expect(quote!.gravureMargin!.actualMargin.lte("0.301")).toBe(true);
    expect(quote!.copperCostPerPiece.eq(D(selected.copperPlateCostPerPiece))).toBe(true);
    expect(quote!.copperAmount.eq(D(selected.copperPlateCost).times(COPPER_SELLING_MARKUP))).toBe(true);
  });

  it("reproduces the 30,000-piece domestic gravure quote and its actual gross margin", () => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: 1,
        fillingMethod: "hopper", fillingLanes: 4, isCustom: false, colorCount: 4,
        bulkUnitPrice: "0", skuCount: 1,
      },
      quantity: "30000",
      printingMethod: "gravure",
      parameters: { productionSpeedPerMinute: "80" },
      targetMargins: ["0.3"],
    });
    const quote = calculateAutomaticQuotation(result, "0.3")!;

    expect(result.film.orderLengthM).toBe("1700");
    expect(result.costComponents).toEqual({
      film: "306163", variableProcessing: "88028.7", fixedLot: "23380.7",
      copperPlate: "125440", bulk: "0", custom: "0", setup: "0",
    });
    expect(result.costTotal).toBe("543012.4");
    expect(result.singleConnectedProcessingCostPerPiece).toBe("3.8");
    // 2026-12 オーナー規則: ①+②+③の原価合計 417,572.4 に対し販売価格基準で30%。
    const margin = quote.gravureMargin!;
    expect(margin.baseCostTotal.toString()).toBe("417572.4");
    expect(margin.targetSalesTotal.toString()).toBe("596532");
    expect(quote.display).toMatchObject({
      filmUnit: "199.2", filmAmount: "338640", fillingUnit: "8.6", fillingAmount: "258000",
      copperColorUnit: "34496", copperAmount: "137984", customAmount: "0", subtotal: "734624",
    });
    expect(margin.salesTotal.toString()).toBe("596640");
    expect(margin.actualMargin.times(100).toDecimalPlaces(3).toString()).toBe("30.013");
    expect(margin.withinTolerance).toBe(true);
    // 銅版は原価＋10%（上限なし）。
    expect(quote.copperAmount.eq(D(result.copperPlateCost).times(COPPER_SELLING_MARKUP))).toBe(true);
    const profit = quote.subtotal.minus(result.costTotal);
    expect(profit.toString()).toBe("191611.6");
    expect(profit.div(quote.subtotal).times(100).toDecimalPlaces(2).toString()).toBe("26.08");
  });

  it("keeps the gravure ①+②+③ margin within [target, target+0.1pt] across quantities and margins", () => {
    for (const quantity of ["5000", "10000", "30000", "50000", "100000"]) {
      const result = calculatePouchCost({
        spec: {
          sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: 1,
          fillingMethod: "hopper", fillingLanes: 4, isCustom: false, colorCount: 4,
          bulkUnitPrice: "0", skuCount: 1,
        },
        quantity,
        printingMethod: "gravure",
        parameters: { productionSpeedPerMinute: "80" },
        targetMargins: ["0.3"],
      });
      for (const target of ["0.25", "0.3", "0.35", "0.355", "0.4"]) {
        const quote = calculateAutomaticQuotation(result, target)!;
        const allocation = quote.gravureMargin!;
        const cost = D(result.costComponents.variableProcessing).plus(result.costComponents.fixedLot).plus(result.costComponents.film);
        const sales = D(quote.display.fillingAmount).plus(quote.display.filmAmount);
        const actual = sales.minus(cost).div(sales);
        expect(allocation.salesTotal.eq(sales)).toBe(true);
        expect(actual.gte(target), `${quantity}/${target}`).toBe(true);
        expect(actual.lte(D(target).plus(GRAVURE_MARGIN_TOLERANCE)), `${quantity}/${target}: ${actual}`).toBe(true);
        expect(D(quote.display.filmUnit).decimalPlaces()).toBeLessThanOrEqual(1);
        expect(D(quote.display.fillingUnit).decimalPlaces()).toBeLessThanOrEqual(1);
        const filmUnit = D(quote.display.filmUnit);
        expect(filmUnit.gte(Decimal.max(100, result.film.unitPrice))).toBe(true);
        expect(filmUnit.lte(Decimal.max(200, D(result.film.unitPrice).toDecimalPlaces(1, Decimal.ROUND_UP)))).toBe(true);
      }
    }
  });

  it("adds the 1d13bb8 connected surcharge on top of the ①+②+③ margin target for 2連・3連 gravure", () => {
    const quoteFor = (connected: 1 | 2 | 3) => {
      const result = calculatePouchCost({
        spec: {
          sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: connected,
          fillingMethod: "hopper", fillingLanes: 4, isCustom: false, colorCount: 4,
          bulkUnitPrice: "0", skuCount: 1,
        },
        quantity: "30000",
        printingMethod: "gravure",
        parameters: { productionSpeedPerMinute: "80" },
        targetMargins: ["0.3"],
      });
      return { result, quote: calculateAutomaticQuotation(result, "0.3")! };
    };
    const expected = {
      1: { processing: "111409.4", fill: "8.6", film: "199.2", filmAmount: "338640", copper: "137984", subtotal: "734624" },
      // 60×80 2연은 전용 마스터로 피치당 2개(오너 답 12/18): 필요 길이·필름이 이전(1개/피치)의 약 절반.
      2: { processing: "199438.1", fill: "12.9", film: "199.9", filmAmount: "339830", copper: "133056", subtotal: "859886" },
      3: { processing: "319939.8", fill: "27.7", film: "199.8", filmAmount: "699300", copper: "137984", subtotal: "1668284" },
    } as const;
    for (const connected of [1, 2, 3] as const) {
      const { result, quote } = quoteFor(connected);
      const allocation = quote.gravureMargin!;
      const rate = D(CONNECTED_FILLING_SURCHARGE[connected]);
      expect(allocation.processingCostTotal.toString()).toBe(expected[connected].processing);
      expect(allocation.connectedSurchargeRate.eq(rate)).toBe(true);
      // 連結加算額 = ①+②原価 ÷ (1−30%) × 加算率。目標額はその分だけ上がる。
      expect(allocation.connectedSurchargeSales.eq(allocation.processingCostTotal.div("0.7").times(rate))).toBe(true);
      expect(allocation.targetSalesTotal.eq(allocation.baseCostTotal.div("0.7").plus(allocation.connectedSurchargeSales))).toBe(true);
      expect(allocation.salesTotal.gte(allocation.targetSalesTotal)).toBe(true);
      expect(allocation.withinTolerance).toBe(true);
      expect(quote.display).toMatchObject({
        fillingUnit: expected[connected].fill,
        filmUnit: expected[connected].film,
        filmAmount: expected[connected].filmAmount,
        copperAmount: expected[connected].copper,
        subtotal: expected[connected].subtotal,
      });
      expect(result.connectedChambers).toBe(connected);
    }
  });

  it("allocates within tolerance when the film band forces the residual onto processing", () => {
    const allocation = allocateGravureSales({
      quantity: D(30000), margin: D("0.3"),
      processingCostTotal: D("111409.4"), filmCostTotal: D("306163"),
      filmOrderLength: D(1700), filmCostPerMeter: D("306163").div(1700),
    });
    expect(allocation.fillingUnit.toString()).toBe("8.6");
    expect(allocation.filmMeterUnit.toString()).toBe("199.2");
    expect(allocation.withinTolerance).toBe(true);
    // 原価/mが200円を超えるときは原価以上に固定され、残額は加工側で吸収する。
    const expensive = allocateGravureSales({
      quantity: D(10000), margin: D("0.3"),
      processingCostTotal: D(50000), filmCostTotal: D(250000),
      filmOrderLength: D(1000), filmCostPerMeter: D(250),
    });
    expect(expensive.filmMeterUnit.toString()).toBe("250");
    expect(expensive.salesTotal.gte(expensive.targetSalesTotal)).toBe(true);
    expect(expensive.withinTolerance).toBe(true);
  });

  it("prices copper plates and custom charges at cost +10% without the old caps", () => {
    const copper = calculateCopperQuotation({ copperPlateCostYen: "200000", copperColorCount: "4", quantity: "10000" })!;
    // 旧規則では1色￥38,000上限だった。新規則は 200,000×1.1÷4 = 55,000。
    expect(copper.copperColorUnit.toString()).toBe("55000");
    expect(copper.copperAmount.toString()).toBe("220000");
    expect(calculateCustomQuotationTotal("285400").toString()).toBe("313940");
    expect(calculateCustomQuotationTotal("270000").toString()).toBe("297000");
    expect(calculateCustomQuotationTotal("0").toString()).toBe("0");
  });

  it("prices connected filling at +20% (2連) and +80% (3連/4連) over the 1連 basis", () => {
    const spec = (connected: 1 | 2 | 3 | 4, lanes = 4): PouchSpec => ({
      sizeKey: "round-50x60",
      fillMlPerChamber: "3",
      connectedChambers: connected,
      fillingMethod: "hopper",
      fillingLanes: lanes,
      isCustom: false,
      colorCount: 4,
      bulkUnitPrice: "0",
      skuCount: 1,
    });
    const run = (connected: 1 | 2 | 3 | 4, lanes = 4) => calculatePouchCost({
      spec: spec(connected, lanes),
      quantity: "10000",
      printingMethod: "digital",
    });
    const single = run(1);
    const twin = run(2);
    const triple = run(3, 3);
    const quad = run(4);
    const margin = "0.4";
    const q1 = calculateAutomaticQuotation(single, margin)!;
    const q2 = calculateAutomaticQuotation(twin, margin)!;
    const q3 = calculateAutomaticQuotation(triple, margin)!;
    const q4 = calculateAutomaticQuotation(quad, margin)!;

    const singleBasis = D(single.singleConnectedFillingCostPerPiece);
    const expectedUnit = (connected: 1 | 2 | 3 | 4, surcharge: string) => singleBasis
      .times(D(connected))
      .times(D(1).plus(D(surcharge)))
      .div(D(1).minus(D(margin)));
    expect(q2.fillingSellingUnit.eq(expectedUnit(2, CONNECTED_FILLING_SURCHARGE[2]))).toBe(true);
    expect(q3.fillingSellingUnit.eq(expectedUnit(3, CONNECTED_FILLING_SURCHARGE[3]))).toBe(true);
    expect(q4.fillingSellingUnit.eq(expectedUnit(4, CONNECTED_FILLING_SURCHARGE[4]))).toBe(true);
    // 1連基準単価6円なら、2連=(6+6)×1.2=14.4円、3連=(6×3)×1.8=32.4円、4連=(6×4)×1.8=43.2円。
    expect(q2.fillingSellingUnit.div(q1.fillingSellingUnit).toNumber()).toBeCloseTo(2.4, 10);
    expect(q3.fillingSellingUnit.div(q1.fillingSellingUnit).toNumber()).toBeCloseTo(5.4, 10);
    expect(q4.fillingSellingUnit.div(q1.fillingSellingUnit).toNumber()).toBeCloseTo(7.2, 10);
    // 原価側は検品室数と速度低下を反映して1連より大きくなる。
    expect(Number(twin.costPerPieceComponents.variableProcessing)).toBeGreaterThan(Number(single.costPerPieceComponents.variableProcessing));
    expect(Number(triple.costPerPieceComponents.variableProcessing)).toBeGreaterThan(Number(twin.costPerPieceComponents.variableProcessing));
  });

  it("rounds filling and film quotation unit prices up to one decimal (2連 60×120 10ml case)", () => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-60x120",
        fillMlPerChamber: "10",
        connectedChambers: 2,
        fillingMethod: "hopper",
        fillingLanes: 4,
        isCustom: false,
        colorCount: 4,
        bulkUnitPrice: "0",
        skuCount: 1,
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    const quote = calculateAutomaticQuotation(result, "0.4")!;
    // デジタルはフィルムm単価（700m帯=450円/m）を先に確定し、
    // 目標合計からの残額を充填・加工単価へ配分して小数第1位へ切り上げる。
    expect(quote.filmOrderLength.eq(D("700"))).toBe(true);
    expect(quote.display.filmUnit).toBe("450");
    expect(quote.display.filmAmount).toBe("315000");
    expect(quote.display.fillingUnit).toBe("35.2");
    expect(quote.fillingAmount.eq(D("35.2").times("10000"))).toBe(true);
  });

  it("separates the bulk line when bulk is sold and hides it when customer-supplied", () => {
    const spec = (bulkUnitPrice: string) => ({
      sizeKey: "round-60x120" as const,
      fillMlPerChamber: "10",
      connectedChambers: 2 as const,
      fillingMethod: "hopper" as const,
      fillingLanes: 4,
      isCustom: false,
      colorCount: 4,
      bulkUnitPrice,
      skuCount: 1,
    });
    const sold = calculateAutomaticQuotation(calculatePouchCost({
      spec: spec("0.37"), quantity: "10000", printingMethod: "digital",
    }), "0.4")!;
    // バルク販売総額＝バルク原価×数量×1.4、販売単価＝総額÷使用量。
    expect(sold.bulkCostPerPiece.gt(0)).toBe(true);
    expect(sold.display.bulkAmount).toBe(D(sold.bulkCostPerPiece).times("10000").times("1.4").toString());
    expect(sold.display.bulkUnit).toBe(D(sold.display.bulkAmount).div(sold.bulkUsage).toDecimalPlaces(1, Decimal.ROUND_UP).toString());
    // ライン構成：充填・加工＋バルク＋フィルムが小計と一致（別ライン化の検証）。
    expect(sold.subtotal.minus(sold.fillingAmount).minus(sold.bulkAmount).minus(D(sold.display.filmAmount)).toNumber()).toBe(0);

    const supplied = calculateAutomaticQuotation(calculatePouchCost({
      spec: spec("0"), quantity: "10000", printingMethod: "digital",
    }), "0.4")!;
    expect(supplied.bulkCostPerPiece.toNumber()).toBe(0);
    expect(supplied.display.bulkUnit).toBe("0");
    expect(supplied.display.bulkAmount).toBe("0");
  });

  it("multiplies 10-yen/g bulk cost by 1.4 without allocating it to filling or film", () => {
    const baseSpec = {
      sizeKey: "round-60x120" as const,
      fillMlPerChamber: "10",
      connectedChambers: 2 as const,
      fillingMethod: "hopper" as const,
      fillingLanes: 4,
      isCustom: false,
      colorCount: 4,
      skuCount: 1,
    };
    const sold = calculateAutomaticQuotation(calculatePouchCost({
      spec: { ...baseSpec, bulkUnitPrice: "10" },
      quantity: "10000",
      printingMethod: "digital",
    }), "0.4")!;
    const supplied = calculateAutomaticQuotation(calculatePouchCost({
      spec: { ...baseSpec, bulkUnitPrice: "0" },
      quantity: "10000",
      printingMethod: "digital",
    }), "0.4")!;

    expect(sold.bulkUsage.gt(0)).toBe(true);
    expect(sold.bulkCostPerPiece.div(sold.bulkUsage).times("10000").toNumber()).toBe(10);
    expect(sold.bulkSellingTotal.eq(sold.bulkCostPerPiece.times("10000").times(BULK_SELLING_MARKUP))).toBe(true);
    expect(sold.bulkSellingUnit.toNumber()).toBe(14);
    expect(sold.display.bulkUnit).toBe("14");
    // 同一条件で客給にしても充填・フィルム配分は変わらない＝バルクは配分対象外。
    expect(sold.display.fillingUnit).toBe(supplied.display.fillingUnit);
    expect(sold.display.filmUnit).toBe(supplied.display.filmUnit);
    expect(sold.display.filmAmount).toBe(supplied.display.filmAmount);
  });

  it("outputs custom charges at cost +10% independent of target margin", () => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-50x60" as const,
        customWidthMm: "50",
        customLengthMm: "60",
        fillMlPerChamber: "3",
        connectedChambers: 1 as const,
        fillingMethod: "hopper" as const,
        fillingLanes: 4,
        isCustom: true,
        colorCount: 2,
        bulkUnitPrice: "0",
        skuCount: 1,
      },
      quantity: "10000",
      printingMethod: "gravure",
    });
    expect(result.customCharge).toBe("285400");

    const quote = calculateAutomaticQuotation(result, "0.3")!;
    expect(quote.customLotCost.toString()).toBe("285400");
    expect(quote.customSaleTotal.toString()).toBe("313940");
    expect(quote.display.customUnit).toBe("313940");
    expect(quote.display.customAmount).toBe("313940");
    expect(calculateAutomaticQuotation(result, "0.4")!.display.customAmount).toBe("313940");
    const copperPerPiece = quote.copperAmount.div(result.quantity);
    const customPerPiece = D(quote.display.customAmount).div(result.quantity);
    expect(Number(quote.display.pricePerPiece) - Number(quote.display.pouchPricePerPiece))
      .toBeCloseTo(Number(copperPerPiece.plus(customPerPiece)), 8);
  });

  it("includes independent setup and custom lines in the simulator summary price", () => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-50x60" as const,
        customWidthMm: "50",
        customLengthMm: "60",
        fillMlPerChamber: "3",
        connectedChambers: 1 as const,
        fillingMethod: "hopper" as const,
        fillingLanes: 4,
        isCustom: true,
        colorCount: 4,
        bulkUnitPrice: "1",
        skuCount: 1,
        setupCost: "100",
        setupQuantity: "1000",
      },
      quantity: "10000",
      printingMethod: "digital",
    });
    const quote = calculateAutomaticQuotation(result, "0.4")!;

    expect(result.setupCost).toBe("100000");
    expect(result.setupQuantity).toBe("1000");
    expect(quote.setupAmount.toString()).toBe("166667");
    expect(quote.display.setupUnit).toBe("166.667");
    expect(quote.display.setupAmount).toBe("166667");

    const lineSum = D(quote.display.fillingAmount)
      .plus(quote.display.bulkAmount)
      .plus(quote.display.setupAmount)
      .plus(quote.display.filmAmount)
      .plus(quote.display.copperAmount)
      .plus(quote.display.customAmount);
    expect(quote.subtotal.eq(lineSum)).toBe(true);
    expect(quote.pricePerPiece.eq(quote.subtotal.div(quote.quantity))).toBe(true);
    expect(quote.display.pricePerPiece).toBe(quote.pricePerPiece.toString());

    // パウチ本体単価は充填・加工＋フィルムのみ。バルクとセットアップは独立ライン。
    const pouchPrice = D(quote.display.fillingAmount).plus(quote.display.filmAmount).div(quote.quantity);
    expect(quote.display.pouchPricePerPiece).toBe(pouchPrice.toString());
    const excludedPerPiece = D(quote.display.bulkAmount)
      .plus(quote.display.setupAmount)
      .plus(quote.display.copperAmount)
      .plus(quote.display.customAmount)
      .div(quote.quantity);
    expect(D(quote.display.pricePerPiece).minus(quote.display.pouchPricePerPiece).eq(excludedPerPiece)).toBe(true);
  });
});
