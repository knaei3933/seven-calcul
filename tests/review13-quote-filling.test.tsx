import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QuotePage from "@/app/quote/quote-client";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

function draft(snapshot: Record<string, unknown>) {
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
    resultHash: "review13-filling",
    calculationFilmTotal: "201000",
    skuNamesRaw: ["バルクA", "バルクB"],
    calculationChecklistSnapshot: {
      connectedChambers: 2,
      fillingMethod: "hopper",
      totalFillMlPerPouch: "35",
      bulkUsageMl: "350000",
      liquids: [
        { liquidName: "バルクA", usageMl: "150000" },
        { liquidName: "バルクB", usageMl: "200000" },
      ],
      skus: [
        { name: "バルクA", quantity: "5000", fillMlPerChamber: "15", colorCount: "4" },
        { name: "バルクB", quantity: "5000", fillMlPerChamber: "20", colorCount: "4" },
      ],
      ...snapshot,
    },
  };
}

function room(position: number, liquidName: string, fillMl: string) {
  return { position, liquidName, fillMl, bulkUnitPriceYen: "1" };
}

describe("review 13 filling specification display", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("hides room breakdown when every chamber in every SKU uses the same bulk", () => {
    const rooms = [room(1, "バルクA", "15"), room(2, "バルクA", "15")];
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({
      chambersBySku: [rooms, rooms.map((entry) => ({ ...entry }))],
      totalFillMlPerPouch: "30",
      skus: [
        { name: "バルクA", quantity: "5000", fillMlPerChamber: "15", colorCount: "4" },
        { name: "バルクB", quantity: "5000", fillMlPerChamber: "15", colorCount: "4" },
      ],
    })));
    render(<QuotePage />);

    expect(screen.getByTestId("filling-spec-summary")).toHaveTextContent("合計 30g/枚");
    expect(screen.getByTestId("filling-spec")).not.toHaveTextContent("15g/室");
    expect(screen.queryByTestId("room-summary")).not.toBeInTheDocument();
  });

  it("shows each room once when a pouch uses different bulks", () => {
    const rooms = [room(1, "バルクA", "15"), room(2, "バルクB", "20")];
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({
      chambersBySku: [rooms],
    })));
    render(<QuotePage />);

    const units = Array.from(screen.getByTestId("room-summary").querySelectorAll(".summary-unit"));
    expect(units.map((unit) => unit.textContent)).toEqual([
      "室1 バルクA 15g ／",
      "室2 バルクB 20g",
    ]);
    expect(units[0]!.compareDocumentPosition(units[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(units[1]!.compareDocumentPosition(screen.getByTestId("filling-spec-summary")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("filling-spec-summary")).toHaveTextContent("＝ 35g/枚");
    expect(screen.getByTestId("filling-spec")).not.toHaveTextContent("15g/室");
  });

  it("summarizes the same room configuration once for repeated SKUs", () => {
    const rooms = [room(1, "バルクA", "15"), room(2, "バルクB", "20")];
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({
      chambersBySku: [rooms, rooms.map((entry) => ({ ...entry }))],
    })));
    render(<QuotePage />);

    const units = Array.from(screen.getByTestId("room-summary").querySelectorAll(".summary-unit"));
    expect(units).toHaveLength(2);
    expect(screen.getByTestId("filling-spec-summary")).toHaveTextContent("＝ 35g/枚");
    expect(screen.getByTestId("filling-spec")).not.toHaveTextContent("バルクA：");
  });

  it("keeps total-only output for legacy snapshots without room data", () => {
    sessionStorage.setItem("pouch-quotation-draft-v1", JSON.stringify(draft({
      chambersBySku: undefined,
      chambers: undefined,
      totalFillMlPerPouch: "35",
    })));
    render(<QuotePage />);

    expect(screen.getByTestId("filling-spec-summary")).toHaveTextContent("合計 35g/枚");
    expect(screen.queryByTestId("room-summary")).not.toBeInTheDocument();
  });
});
