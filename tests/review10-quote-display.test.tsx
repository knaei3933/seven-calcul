import { runInNewContext } from "node:vm";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QuotePage from "@/app/quote/quote-client";
import { measureQuoteOverflow, measureQuoteOverflowInPage } from "@/lib/quote-overflow";

const issuancePdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/lib/quote-preview-svg", () => ({
  serializeQuotationPreviewToHtmlDocument: vi.fn(() => "%PDF"),
}));

function draft(overrides: Record<string, unknown> = {}) {
  return {
    productSummary: "バルクA / バルクB",
    sizeSummary: "60×80mm / 2連",
    quantity: "10000",
    targetMargin: "0.4",
    fillingCostPerPiece: "53.8",
    filmCostPerPiece: "20.1",
    filmMeterPrice: "402",
    filmOrderLengthM: "500",
    totalCostPerPiece: "73.9",
    calculationVersion: "simulator-linked",
    resultHash: "review10-display",
    calculationFilmTotal: "201000",
    skuNamesRaw: ["バルクA", "バルクB"],
    calculationChecklistSnapshot: {
      connectedChambers: 2,
      fillingMethod: "hopper",
      totalFillMlPerPouch: "50",
      bulkUsageMl: "676000",
      liquids: [
        { liquidName: "バルクA", usageMl: "218000" },
        { liquidName: "バルクB", usageMl: "458000" },
      ],
      skus: [
        { name: "旧製品A", quantity: "4000", fillMlPerChamber: "20", colorCount: "4" },
        { name: "旧製品B", quantity: "6000", fillMlPerChamber: "30", colorCount: "4" },
      ],
    },
    ...overrides,
  };
}

describe("review 10 quotation display rules", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(issuancePdfBytes), { status: 200 })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows g with the specific-gravity note and hides SKU × chamber details", () => {
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft()));
    render(<QuotePage />);
    const spec = screen.getByTestId("quote-spec");
    expect(screen.getByTestId("filling-spec")).toHaveTextContent("合計 52g/枚");
    expect(screen.getByTestId("filling-spec")).toHaveTextContent("比重1");
    expect(screen.getByTestId("bulk-supply-amount")).toHaveTextContent("液別合計");
    expect(screen.getByTestId("bulk-supply-amount")).toHaveTextContent("合計 676,000g");
    const liquidUnits = Array.from(screen.getByTestId("liquid-summary").querySelectorAll(".summary-unit"));
    expect(liquidUnits.map((unit) => unit.textContent)).toEqual([
      "バルクA 218,000g",
      "バルクB 458,000g",
    ]);
    expect(liquidUnits.every((unit) => unit.classList.contains("summary-unit"))).toBe(true);
    const skuUnits = Array.from(screen.getByTestId("sku-summary").querySelectorAll(".summary-unit"));
    expect(skuUnits.map((unit) => unit.textContent)).toEqual([
      "バルクA 4,000枚",
      "バルクB 6,000枚",
    ]);
    expect(spec).not.toHaveTextContent("1室:");
    expect(spec).not.toHaveTextContent("20ml");
  });

  it("uses legacy product names only when a bulk name is empty", () => {
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({
      productSummary: "旧製品A / 旧製品B",
      skuNamesRaw: ["", "旧製品B"],
    })));
    render(<QuotePage />);
    expect(screen.getByLabelText("バルク名（SKU-1）★")).toHaveValue("");
    expect(screen.getByTestId("quote-spec")).toHaveTextContent("旧製品A / 旧製品B");
    expect(screen.getByTestId("sku-summary")).toHaveTextContent("旧製品A 4,000枚");
    expect(screen.getByTestId("sku-summary")).toHaveTextContent("旧製品B 6,000枚");
  });

  it("keeps the bulk price line sold and shows the supply note only for customer supply", () => {
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({ bulkCostPerPiece: "48.6" })));
    render(<QuotePage />);
    expect(screen.getByTestId("bulk-line")).toBeVisible();
    expect(screen.getByTestId("bulk-unit-price")).toHaveTextContent("/g");
    expect(screen.getByTestId("bulk-usage")).toHaveTextContent("676,000 g");
    expect(screen.queryByTestId("bulk-supply-amount")).not.toBeInTheDocument();

    cleanup();
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({ bulkCostPerPiece: "0" })));
    render(<QuotePage />);
    expect(screen.queryByTestId("bulk-line")).not.toBeInTheDocument();
    expect(screen.getByTestId("bulk-supply-amount")).toHaveTextContent("貴社ご支給ください");
  });
});

describe("quote overflow measurement", () => {
  it("detects content outside the A4 sheet", () => {
    document.body.innerHTML = `
      <article class="a4-sheet"><div class="quote-a4-fit"><div id="content"></div></div></article>
    `;
    const rect = (top: number, bottom: number) => ({
      top, bottom, left: 0, right: 794, width: 794, height: bottom - top, x: 0, y: top,
      toJSON: () => ({}),
    }) as DOMRect;
    const sheet = document.querySelector(".a4-sheet") as HTMLElement;
    const fit = document.querySelector(".quote-a4-fit") as HTMLElement;
    const content = document.querySelector("#content") as HTMLElement;
    sheet.getBoundingClientRect = () => rect(0, 1123);
    fit.getBoundingClientRect = () => rect(0, 1123);
    content.getBoundingClientRect = () => rect(0, 1125.5);
    const result = measureQuoteOverflow(1123, 794);
    expect(result.bottomOverflow).toBe(true);
    expect(result.ratio).toBeGreaterThan(1);
    const measureInRenderer = runInNewContext(
      `(${measureQuoteOverflowInPage.toString()})`,
      { document },
    ) as typeof measureQuoteOverflowInPage;
    expect(measureInRenderer({ budgetHeightPx: 1123, budgetWidthPx: 794 })).toEqual(result);
  });

  it("detects a price value outside its card and overlap with the item table", () => {
    document.body.innerHTML = `
      <article class="a4-sheet"><div class="quote-a4-fit">
        <section class="price-highlight"><div class="price-card"><span id="price-value">￥123.2/枚</span></div></section>
        <table class="quote-table"><thead><tr><th>品名・仕様</th></tr></thead></table>
      </div></article>
    `;
    const rect = (top: number, bottom: number, left = 0, right = 794) => ({
      top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top,
      toJSON: () => ({}),
    }) as DOMRect;
    const sheet = document.querySelector(".a4-sheet") as HTMLElement;
    const fit = document.querySelector(".quote-a4-fit") as HTMLElement;
    const card = document.querySelector(".price-card") as HTMLElement;
    const cards = document.querySelector(".price-highlight") as HTMLElement;
    const value = document.querySelector("#price-value") as HTMLElement;
    const table = document.querySelector(".quote-table") as HTMLElement;
    sheet.getBoundingClientRect = () => rect(0, 1123);
    fit.getBoundingClientRect = () => rect(0, 1123);
    card.getBoundingClientRect = () => rect(100, 140);
    cards.getBoundingClientRect = () => rect(100, 140);
    value.getBoundingClientRect = () => rect(140, 158);
    table.getBoundingClientRect = () => rect(137.5, 180);
    const result = measureQuoteOverflow(1123, 794);
    expect(result.priceBoxOverflow).toBe(true);
    expect(result.sectionOverlap).toBe(true);
    expect(result.ratio).toBeGreaterThan(1);
  });
});
