import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const Client = (await import("@/app/admin/film-prices/film-prices-client")).default;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function addMonths(from: string): string {
  const date = new Date(`${from}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return date.toISOString().slice(0, 10);
}

describe("digital film price admin display", () => {
  it("shows a legacy one-month row as active and an open-ended row without an end date", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const priorYear = String(Number(today.slice(0, 4)) - 2) + today.slice(4);
    const olderYear = String(Number(today.slice(0, 4)) - 3) + today.slice(4);
    const prices = [
      {
        id: 2,
        band: "lte570" as const,
        tier: "500" as const,
        unitPriceYenPerM: "348.5",
        effectiveFrom: priorYear,
        effectiveTo: addMonths(priorYear),
        memo: "legacy automatic one month",
        updatedBy: "admin",
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
      {
        id: 3,
        band: "lte570" as const,
        tier: "1000" as const,
        unitPriceYenPerM: "252",
        effectiveFrom: priorYear,
        effectiveTo: "9999-12-31",
        memo: "open-ended",
        updatedBy: "admin",
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
      {
        id: 1,
        band: "lte570" as const,
        tier: "500" as const,
        unitPriceYenPerM: "328",
        effectiveFrom: olderYear,
        effectiveTo: priorYear,
        memo: "closed successor",
        updatedBy: "admin",
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
      if (url.toString().includes("gravure-y")) return Response.json({ prices: [] });
      if (url.toString().includes("gravure-k")) return Response.json({ parameterSets: [] });
      if (url.toString().includes("gravure-audit")) return Response.json({ audit: [], snapshots: [] });
      return Response.json({ prices });
    }));

    render(<Client />);

    const input = await screen.findByLabelText("570mm以下 〜999m");
    expect(input).toHaveValue("348.5");
    expect(await screen.findByText(`${priorYear}〜`)).toBeInTheDocument();
    const activeCells = screen.getAllByText("適用中");
    expect(activeCells).toHaveLength(2);
    expect(screen.getByText("期限切れ")).toBeInTheDocument();
  });
});
