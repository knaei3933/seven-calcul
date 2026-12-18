import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import QuotePage from "@/app/quote/quote-client";
import { calculatePouchCost, type CalculationInput } from "@/lib/calculation";
import { defaultParameters } from "@/lib/constants";
import { buildRecalculatedQuotationDraft } from "@/lib/quotation-draft";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const { serializeQuotationPreviewMock } = vi.hoisted(() => ({
  serializeQuotationPreviewMock: vi.fn(),
}));
vi.mock("@/lib/quote-preview-svg", () => ({
  serializeQuotationPreviewToHtmlDocument: serializeQuotationPreviewMock,
}));

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// 패널 원가 기준 = 발행 심사(profitAudit)와 같은 원가 구성: 충전+벌크+설비+필름+동판+금형.
function draftCostPerPiece(draft: ReturnType<typeof digitalDraft>) {
  return D(draft.fillingCostPerPiece)
    .plus(D(draft.bulkCostPerPiece ?? "0"))
    .plus(D(draft.filmCostPerPiece))
    .plus(D(draft.copperPlateCostPerPiece ?? "0"));
}

function digitalDraft(quantity = "10000") {
  const request: CalculationInput = {
    spec: {
      sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: 1,
      fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
      bulkUnitPrice: "0", skuCount: 1, skuNames: [""],
      skuQuantities: [quantity],
    },
    quantity, printingMethod: "digital", parameters: defaultParameters,
    recommendationMode: true, selectedCandidateId: "", selectedCandidateTargetMargins: ["0.4"],
  };
  return buildRecalculatedQuotationDraft(calculatePouchCost(request), request, {
    quotationNumber: "", skuNames: [""], targetMargin: "0.4", filmComposition: "PET12+AL7+PET12+LLDPE50",
  });
}

async function renderWithDraft(quantity = "10000") {
  sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft(quantity)));
  render(<QuotePage />);
  await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());
}

function parseSheetNumber(raw: string) {
  return D(raw.replace(/[,，]/g, "").replace(/[^\d.-]/g, ""));
}

function readDecimal(testId: string) {
  return parseSheetNumber(screen.getByTestId(testId).textContent!);
}

describe("sale price adjustment panel", () => {
  it("shows cost, sale price, profit, and margin with Japanese labels", async () => {
    const draft = digitalDraft();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const cost = draftCostPerPiece(draft);
    expect(readDecimal("panel-cost-per-piece").toDecimalPlaces(1).eq(cost.toDecimalPlaces(1))).toBe(true);
    expect(readDecimal("panel-profit-per-piece").gte(0)).toBe(true);
    expect(screen.getByTestId("panel-margin-display").textContent).toMatch(/%/);
    expect(screen.getByTestId("panel-price-input")).toBeVisible();
    expect(screen.getByTestId("panel-margin-input")).toBeVisible();
    expect(screen.getByTestId("panel-sale-total").textContent).not.toBe("");
    expect(screen.getByTestId("panel-profit-total").textContent).not.toBe("");
    expect(screen.getByTestId("panel-cost-total").textContent).not.toBe("");
    // 패널 문구는 모두 일본어다.
    expect(screen.getByText("原価（1個）")).toBeVisible();
    expect(screen.getByText("原価合計")).toBeVisible();
    expect(screen.getByText("販売価格合計（税抜）")).toBeVisible();
    expect(screen.getByText("利益（1個）")).toBeVisible();
    expect(screen.getByText("利益合計")).toBeVisible();
    expect(screen.getByLabelText("利益率")).toBeVisible();
    expect(screen.getByText("自動値に戻す")).toBeVisible();
    // 한국어 문구가 화면에 남지 않는다.
    expect(screen.queryByText("원가 개당")).toBeNull();
    expect(screen.queryByText("자동값으로")).toBeNull();
    expect(screen.queryByLabelText("판매가 개당")).toBeNull();
  });

  it("shows a manual badge while values differ from the automatic calculation", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());
    expect(screen.queryByTestId("panel-manual-badge")).toBeNull();

    await user.type(screen.getByTestId("panel-margin-input"), "30");
    await user.tab();
    expect(screen.getByTestId("panel-manual-badge")).toHaveTextContent("手動");

    await user.click(screen.getByTestId("panel-reset-auto"));
    await waitFor(() => expect(screen.queryByTestId("panel-manual-badge")).toBeNull());
  });

  it("warns in red when the sale price is at or below cost", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());
    expect(screen.queryByTestId("panel-warning")).toBeNull();

    // 원가보다 낮은 판매 단가 → 빨간 경고.
    await user.clear(screen.getByTestId("panel-price-input"));
    await user.type(screen.getByTestId("panel-price-input"), "1");
    await user.tab();
    const warning = screen.getByTestId("panel-warning");
    expect(warning).toBeVisible();
    expect(warning.className).toMatch(/warning/);

    // 이익률 0% 입력도 원가=판매가 경고.
    await user.clear(screen.getByTestId("panel-margin-input"));
    await user.type(screen.getByTestId("panel-margin-input"), "0");
    await user.tab();
    expect(screen.getByTestId("panel-warning")).toBeVisible();

    await user.click(screen.getByTestId("panel-reset-auto"));
    await waitFor(() => expect(screen.queryByTestId("panel-warning")).toBeNull());
  });

  it("keeps raw typing in the inputs and commits only on blur", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    // 타이핑 중에는 친 글자가 그대로 남는다(재형식화·커서 점프 없음).
    const marginInput = screen.getByTestId("panel-margin-input") as HTMLInputElement;
    await user.clear(marginInput);
    await user.type(marginInput, "40.5");
    // 타이핑 중: 친 글자 그대로(40.5), 재형식화 없음.
    expect(marginInput.value).toBe("40.5");
    await user.tab();
    await waitFor(() => {
      // blur 확정 후: 입력 칸은 반영된 실제 이익률로, 표시도 40.6%대.
      expect((screen.getByTestId("panel-margin-input") as HTMLInputElement).value).toBe("40.61");
      expect(screen.getByTestId("panel-margin-display").textContent).toContain("40.6");
    });

    const priceInput = screen.getByTestId("panel-price-input") as HTMLInputElement;
    await user.clear(priceInput);
    await user.type(priceInput, "61.4");
    expect(priceInput.value).toBe("61.4");
    await user.tab();
    await waitFor(() => {
      expect((screen.getByTestId("panel-price-input") as HTMLInputElement).value).toBe("61.4");
      // 61.4엔 × 10,000장 = 614,000엔
      expect(screen.getByTestId("panel-sale-total").textContent).toContain("614,000");
    });
  });

  it("recomputes the sale price immediately when the margin is edited", async () => {
    const user = userEvent.setup();
    const draft = digitalDraft();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const cost = draftCostPerPiece(draft);
    const quantity = D(draft.quantity);
    const costTotal = cost.times(quantity);
    const filmAmountBefore = screen.getByLabelText("フィルム金額").textContent;

    const marginInput = screen.getByTestId("panel-margin-input");
    await user.clear(marginInput);
    await user.type(marginInput, "50");
    await user.tab();

    // 판매가 개당 = 원가 ÷ (1 − 0.50), 소수 1자리 올림.
    const expectedPrice = cost.div(D("0.5")).toDecimalPlaces(1, Decimal.ROUND_UP);
    const expectedSubtotal = expectedPrice.times(quantity).floor();
    expect(readDecimal("panel-profit-per-piece").toDecimalPlaces(1).eq(expectedPrice.minus(cost).toDecimalPlaces(1))).toBe(true);
    expect(readDecimal("panel-profit-total").toDecimalPlaces(0).eq(expectedSubtotal.minus(costTotal).toDecimalPlaces(0))).toBe(true);
    expect(screen.getByTestId("panel-margin-display").textContent).toContain("50");
    // 명세 라인(필름 금액)은 그대로 유지되고 차액은 단순 조정으로 흡수된다.
    expect(screen.getByLabelText("フィルム金額").textContent).toBe(filmAmountBefore);
  });

  it("recomputes the margin immediately when the sale price is edited", async () => {
    const user = userEvent.setup();
    const draft = digitalDraft();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const cost = draftCostPerPiece(draft);
    const quantity = D(draft.quantity);
    const priceInput = screen.getByTestId("panel-price-input");
    const manualPrice = cost.times("1.3").toDecimalPlaces(1, Decimal.ROUND_UP);
    await user.clear(priceInput);
    await user.type(priceInput, manualPrice.toFixed(1));
    await user.tab();

    const shownPrice = readDecimal("panel-profit-per-piece").plus(cost).toDecimalPlaces(1);
    expect(shownPrice.eq(manualPrice)).toBe(true);
    const expectedMargin = manualPrice.minus(cost).div(manualPrice).times(100).toDecimalPlaces(2);
    const shownMargin = parseSheetNumber(screen.getByTestId("panel-margin-display").textContent!.replace("%", ""));
    expect(shownMargin.toDecimalPlaces(2).eq(expectedMargin)).toBe(true);
    // 소계는 판매가 × 수량(원 단위 버림), 이익 총은 소계 − 원가 총.
    const expectedSubtotal = manualPrice.times(quantity).floor();
    expect(readDecimal("panel-profit-total").toDecimalPlaces(0).eq(expectedSubtotal.minus(cost.times(quantity)).toDecimalPlaces(0))).toBe(true);
  });

  it("returns every adjusted value to the automatic calculation with one button", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const marginInput = screen.getByTestId("panel-margin-input");
    await user.clear(marginInput);
    await user.type(marginInput, "30");
    await user.tab();
    expect(screen.getByTestId("panel-margin-display").textContent).toContain("30");

    await user.click(screen.getByTestId("panel-reset-auto"));
    await waitFor(() => {
      const draft = digitalDraft();
      const cost = draftCostPerPiece(draft);
      // 목표 이익률(기본 40%)의 자동 판매가로 돌아온다.
      const automaticPrice = cost.div(D("0.6"));
      const shown = readDecimal("panel-profit-per-piece").plus(cost);
      expect(shown.minus(automaticPrice).abs().lt(1)).toBe(true);
    });
  });
});

describe("manual entry persistence on the quotation sheet", () => {
  it("keeps a manual film amount when another line is edited", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const filmAmount = screen.getByLabelText("フィルム金額");
    await user.clear(filmAmount);
    await user.type(filmAmount, "250000");
    await user.tab();
    expect(filmAmount).toHaveTextContent("250,000");

    // 다른 라인(충전 단가)을 바꿔도 사용자가 직접 친 필름 금액은 유지된다.
    const fillingUnit = screen.getByLabelText("充填・加工単価");
    await user.clear(fillingUnit);
    await user.type(fillingUnit, "90");
    await user.tab();
    expect(screen.getByLabelText("フィルム金額")).toHaveTextContent("250,000");
    expect(screen.getByLabelText("充填・加工金額")).toHaveTextContent("900,000");
  });

  it("keeps manual unit prices when the quantity changes", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const fillingUnit = screen.getByLabelText("充填・加工単価");
    await user.clear(fillingUnit);
    await user.type(fillingUnit, "90");
    await user.tab();
    expect(fillingUnit).toHaveTextContent("90");

    const quantityCell = screen.getAllByLabelText("数量")[0]!;
    await user.clear(quantityCell);
    await user.type(quantityCell, "12000");
    await user.tab();

    await waitFor(() => {
      // 사용자가 친 단가는 수량 변경 후에도 유지되고, 금액은 수량에 맞게 다시 계산된다.
      expect(screen.getByLabelText("充填・加工単価")).toHaveTextContent("90");
      expect(screen.getByLabelText("充填・加工金額")).toHaveTextContent("1,080,000");
    });
  });

  it("keeps manual lines when the subtotal is edited and absorbs the difference as an adjustment", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const filmBefore = screen.getByLabelText("フィルム金額").textContent;
    const fillingBefore = screen.getByLabelText("充填・加工金額").textContent;

    const subtotalCell = screen.getByLabelText("小計");
    await user.clear(subtotalCell);
    await user.type(subtotalCell, "1500000");
    await user.tab();

    // 라인 금액은 재배분되지 않고, 차액은 단순 조정(端数調整)으로 흡수된다.
    expect(screen.getByLabelText("フィルム金額").textContent).toBe(filmBefore);
    expect(screen.getByLabelText("充填・加工金額").textContent).toBe(fillingBefore);
    const adjustmentCell = screen.getByLabelText("端数調整");
    const lineTotal = parseSheetNumber(filmBefore!).plus(parseSheetNumber(fillingBefore!));
    const adjustment = parseSheetNumber(adjustmentCell.textContent!);
    expect(lineTotal.plus(adjustment).eq(D("1500000"))).toBe(true);
  });
});