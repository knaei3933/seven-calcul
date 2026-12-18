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
      // blur 확정 후에도 친 이익률(40.5)은 그대로고, 실제 이익률은 옆에 작게 표시된다.
      expect((screen.getByTestId("panel-margin-input") as HTMLInputElement).value).toBe("40.5");
      expect(screen.getByTestId("panel-margin-display").textContent).toContain("40.6");
      expect(screen.getByTestId("panel-margin-actual").textContent).toContain("40.6");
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
      // 목표 이익률(기본 40%)의 자동 판매가로 돌아온다(단가 0.1엔 올림으로 실이익률은 40% 근처).
      const margin = parseSheetNumber(screen.getByTestId("panel-margin-display").textContent!.replace("%", ""));
      expect(margin.gte(39.5)).toBe(true);
      expect(margin.lte(40.2)).toBe(true);
      // 이익률 입력칸도 자동값(실이익률)으로 되돌아간다.
      expect((screen.getByTestId("panel-margin-input") as HTMLInputElement).value).toBe(margin.toDecimalPlaces(2).toString());
    });
  });
});

describe("sale panel freeze and reissue consistency", () => {
  it("freezes the filling line when the panel margin is edited and absorbs the difference as an adjustment", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    // 자동 줄 값을 먼저 기록한다(편집 후 동일해야 한다).
    const fillingBefore = screen.getByLabelText("充填・加工金額").textContent;
    const filmBefore = screen.getByLabelText("フィルム金額").textContent;
    expect(parseSheetNumber(fillingBefore!).gt(0)).toBe(true);

    await user.clear(screen.getByTestId("panel-margin-input"));
    await user.type(screen.getByTestId("panel-margin-input"), "50");
    await user.tab();

    // 줄 금액은 고정되고, 소계−줄 합이 단순조정으로 파생된다.
    expect(screen.getByLabelText("充填・加工金額").textContent).toBe(fillingBefore);
    expect(screen.getByLabelText("フィルム金額").textContent).toBe(filmBefore);
    const lineSum = parseSheetNumber(fillingBefore!).plus(parseSheetNumber(filmBefore!));
    const subtotal = parseSheetNumber(screen.getByTestId("panel-sale-total").textContent!);
    const adjustment = screen.getByLabelText("端数調整").textContent!;
    const adjustmentValue = adjustment.trim() === "-" ? D(0) : parseSheetNumber(adjustment);
    expect(lineSum.plus(adjustmentValue).eq(subtotal)).toBe(true);
    // 이익률 50% → 판매 단가 = 원가 ÷ 0.5(소수 1자리 올림) → 소계는 그 ×수량.
    const cost = draftCostPerPiece(digitalDraft());
    const expectedPrice = cost.div(D("0.5")).toDecimalPlaces(1, Decimal.ROUND_UP);
    expect(subtotal.eq(expectedPrice.times(10000).floor())).toBe(true);
  });

  it("lets later line edits move the subtotal after an earlier edit filled it", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    // 첫 편집: 充填単価 90 → 소계 1,125,000(90×10,000+225,000).
    const fillingUnit = screen.getByLabelText("充填・加工単価");
    await user.clear(fillingUnit);
    await user.type(fillingUnit, "90");
    await user.tab();
    await waitFor(() => expect(screen.getByLabelText("小計")).toHaveTextContent("1,125,000"));

    // 두 번째 편집: 充填金額 1,200,000 → 소계가 1,425,000으로 다시 계산된다(H2).
    const fillingAmount = screen.getByLabelText("充填・加工金額");
    await user.clear(fillingAmount);
    await user.type(fillingAmount, "1200000");
    await user.tab();
    await waitFor(() => expect(screen.getByLabelText("小計")).toHaveTextContent("1,425,000"));
    // 화면 값 = 전송 값: 단가 표시도 120으로 갱신된다.
    expect(screen.getByLabelText("充填・加工単価")).toHaveTextContent("120");
  });

  it("does not re-apply a stale margin draft on focus+blur without typing (N-H4)", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    await user.clear(screen.getByTestId("panel-margin-input"));
    await user.type(screen.getByTestId("panel-margin-input"), "50");
    await user.tab();
    const priceAfterMargin = (screen.getByTestId("panel-price-input") as HTMLInputElement).value;

    await user.clear(screen.getByTestId("panel-price-input"));
    await user.type(screen.getByTestId("panel-price-input"), "150");
    await user.tab();
    await waitFor(() => {
      expect((screen.getByTestId("panel-price-input") as HTMLInputElement).value).toBe("150");
    });

    // 마진 칸을 포커스만 하고 아무것도 입력하지 않은 채 블러 → 단가 유지(N-H4).
    await user.click(screen.getByTestId("panel-margin-input"));
    await user.click(screen.getByTestId("panel-cost-per-piece"));
    expect((screen.getByTestId("panel-price-input") as HTMLInputElement).value).toBe("150");

    void priceAfterMargin;
  });

  it("recalculates with the edited quantity when 現行の単価で再計算 is clicked (낮음1)", async () => {
    const user = userEvent.setup();
    const { calculatePouchCost } = await import("@/lib/calculation");
    // 「現行の単価で再計算」 버튼은 재계산 필요 상태(digitalDraftNeedsRecalculation)에서 나타난다:
    // 초안의 filmUnitPrices 를 제거해 그 상태로 시작한다.
    const staleDraft = digitalDraft();
    staleDraft.calculationRequest = {
      ...staleDraft.calculationRequest!,
      parameters: { ...defaultParameters, filmUnitPrices: undefined } as never,
    };
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(staleDraft));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());
    await waitFor(() => expect(screen.getByRole("button", { name: "現行の単価で再計算" })).toBeVisible());

    // 수량 편집(가격 카드의 数量 칸): 10,000 → 20,000.
    const quantityCell = screen.getAllByLabelText("数量")[0]!;
    await user.clear(quantityCell);
    await user.type(quantityCell, "20000");
    await user.tab();

    // 현행 식·편집后的 수량으로 서버가 재계산한 결과를 돌려주는 모의 /api/calculate
    const calculateBodies: CalculationInput[] = [];
    global.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as CalculationInput;
      calculateBodies.push(body);
      const result = calculatePouchCost(body);
      return new Response(JSON.stringify({ result }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    await user.click(await screen.findByRole("button", { name: "現行の単価で再計算" }));
    await waitFor(() => {
      // 재계산 후에도 입력한 수량(20,000)이 유지된다(말없이 10,000 으로 되돌리지 않음).
      expect((screen.getAllByLabelText("数量")[0] as HTMLElement).textContent).toContain("20,000");
    }, { timeout: 10000 });
    // 재계산 요청은 사용자가 편집한 수량(20,000)으로 서버에 보내야 한다.
    const recalcBody = calculateBodies.at(-1)!;
    expect(recalcBody.quantity).toBe("20000");
    const skuSum = (recalcBody.spec.skuQuantities ?? []).reduce((acc, q) => acc.plus(q), D(0));
    expect(skuSum.toString()).toBe(D(recalcBody.quantity).toString());
  });

  it("warns when a manually edited tax differs from the rate-based calculation (낮음2)", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    // 자동 계산 세금일 때는 경고가 없다.
    expect(screen.queryByTestId("tax-rate-warning")).not.toBeInTheDocument();

    // 세금을 10% 계산과 다르게 손으로 넣으면 발행 버튼 옆에 이유가 보인다.
    const taxCell = screen.getByLabelText("消費税");
    await user.clear(taxCell);
    await user.type(taxCell, "42001");
    await user.tab();

    const warning = screen.getByTestId("tax-rate-warning");
    expect(warning).toBeVisible();
    expect(warning).toHaveTextContent("消費税額が税率計算（10%）と一致しません。");
  });

  it("sends the typed film amount as displayed instead of the clamped value", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(digitalDraft()));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());

    const filmAmount = screen.getByLabelText("フィルム金額");
    await user.clear(filmAmount);
    await user.type(filmAmount, "250000");
    await user.tab();
    await waitFor(() => expect(filmAmount).toHaveTextContent("250,000"));

    // 이후 판매가 패널 편집에도 필름 금액(화면 값)은 유지된다.
    await user.clear(screen.getByTestId("panel-margin-input"));
    await user.type(screen.getByTestId("panel-margin-input"), "50");
    await user.tab();
    await waitFor(() => {
      expect(screen.getByLabelText("フィルム金額")).toHaveTextContent("250,000");
      const subtotal = parseSheetNumber(screen.getByTestId("panel-sale-total").textContent!);
      const lineSum = parseSheetNumber(screen.getByLabelText("充填・加工金額").textContent!)
        .plus(parseSheetNumber("250,000"));
      const adjustmentCell = screen.getByLabelText("端数調整").textContent!;
      const adjustment = adjustmentCell.trim() === "-" ? D(0) : parseSheetNumber(adjustmentCell);
      expect(lineSum.plus(adjustment).eq(subtotal)).toBe(true);
    });
  });

  it("shows the panel read-only with a note for gravure quotes", async () => {
    const { calculatePouchCost } = await import("@/lib/calculation");
    const { buildQuotationDraft } = await import("@/lib/quotation-draft");
    const { defaultGravureYSupplierRows } = await import("@/lib/sasche-gravure");
    const request: Parameters<typeof calculatePouchCost>[0] = {
      spec: {
        sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: 1,
        fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
        bulkUnitPrice: "0", skuCount: 1, skuNames: [""], skuQuantities: ["10000"],
      },
      quantity: "10000",
      printingMethod: "gravure",
      gravureYRows: defaultGravureYSupplierRows().map((row) => ({
        ...row, supplierUnitPriceYenPerM: "110", effectiveFrom: "2026-10-01", effectiveTo: "2099-12-31",
      })),
      targetMargins: ["0.3"],
    };
    const result = calculatePouchCost(request);
    const draft = buildQuotationDraft(result, {
      quotationNumber: "",
      sourceHash: result.audit.resultJsonSha256,
      resultHash: result.audit.resultJsonSha256,
      widthMm: "60",
      lengthMm: "80",
      connected: "1",
      skuNames: ["テスト製品"],
      targetMargin: "0.3",
      printingMethod: "gravure",
      filmComposition: "PET12+AL7+PET12+LLDPE50μ",
      parameters: defaultParameters,
      lossRate: defaultParameters.lossRate,
      bulkUnitPrice: "0",
      webWidthMm: 556,
      lanes: 4,
      pitchMm: "86",
      pitchAddMm: "6",
      prodMultiplier: 1,
      colorCount: 4,
    });
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("sale-adjust-panel")).toBeVisible());
    // 그라비아는 판매 단가·이익률 입력이 없다(읽기 전용) + 안내 문구.
    expect(screen.getByTestId("panel-gravure-note")).toHaveTextContent("グラビアは明細で調整");
    expect(screen.queryByTestId("panel-price-input")).toBeNull();
    expect(screen.queryByTestId("panel-margin-input")).toBeNull();
    // 숫자 표시는 유지된다.
    expect(screen.getByTestId("panel-cost-per-piece")).toBeVisible();
    expect(screen.getByTestId("panel-margin-display")).toBeVisible();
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