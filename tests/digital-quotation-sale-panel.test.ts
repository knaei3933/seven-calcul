import { describe, expect, it } from "vitest";
import { readDigitalQuotationSale } from "@/lib/digital-quotation-sale";

// 판매가 조정 패널(줄 고정 + 端数調整 흡수)과 서버 검증기의 정합 시험.
function panelBasis(topOverrides: Record<string, string>, payloadOverrides: Record<string, string> = {}) {
  return {
    quotationNumber: "S7-PANEL-1",
    validUntil: "2027-01-15",
    quantity: "10000",
    filmOrderLengthM: "500",
    bulkUsageMl: "0",
    targetMargin: "0.4",
    taxRatePercent: "10",
    pricePerPiece: "50",
    subtotal: "500000",
    tax: "50000",
    grandTotal: "550000",
    ...topOverrides,
    payload: {
      fillingUnitDisplay: "19.5",
      fillingAmountDisplay: "195000",
      bulkUnitDisplay: "0",
      bulkAmountDisplay: "0",
      setupUnitDisplay: "0",
      setupAmountDisplay: "0",
      setupQuantity: "1",
      copperUnitDisplay: "0",
      copperColorCount: "0",
      copperAmountDisplay: "0",
      customUnitDisplay: "0",
      customAmountDisplay: "0",
      customQuantity: "1",
      filmUnitDisplay: "450",
      filmPouchUnitDisplay: "22.5",
      filmAmountDisplay: "225000",
      adjustmentDisplay: "80000",
      pricePerPieceDisplay: "50",
      subtotalDisplay: "500000",
      taxDisplay: "50000",
      grandTotalDisplay: "550000",
      ...payloadOverrides,
    },
  };
}

describe("digital sale validator with the sale panel semantics", () => {
  it("accepts a panel-priced sale whose frozen lines and adjustment add up to the subtotal", () => {
    // 패널 단가 50엔 → 소계 500,000. 줄(195,000+225,000)은 고정, 잔차 80,000은 단순조정.
    const sale = readDigitalQuotationSale(panelBasis({}));
    expect(sale).not.toBeNull();
    expect(sale!.values.pricePerPiece).toBe("50");
    expect(sale!.values.subtotal).toBe("500000");
    expect(sale!.values.adjustmentDisplay).toBe("80000");
  });

  it("still rejects the pre-fix state where a recomputed filling line breaks the line sum", () => {
    // 수정 전 재현(레뷰 H1): 充填 잔차 재계산(281,000) + 옛 단순조정(86,000) → 줄 합 불일치.
    const sale = readDigitalQuotationSale(panelBasis(
      { pricePerPiece: "50.6", subtotal: "506000", tax: "50600", grandTotal: "556600" },
      {
        fillingAmountDisplay: "281000",
        adjustmentDisplay: "86000",
        pricePerPieceDisplay: "50.6",
        subtotalDisplay: "506000",
        taxDisplay: "50600",
        grandTotalDisplay: "556600",
      },
    ));
    expect(sale).toBeNull();
  });

  it("keeps accepting the automatic sale whose unit price equals lines ÷ quantity", () => {
    const sale = readDigitalQuotationSale(panelBasis(
      { pricePerPiece: "42", subtotal: "420000", tax: "42000", grandTotal: "462000" },
      {
        adjustmentDisplay: "-",
        pricePerPieceDisplay: "42",
        subtotalDisplay: "420000",
        taxDisplay: "42000",
        grandTotalDisplay: "462000",
      },
    ));
    expect(sale).not.toBeNull();
  });
});
