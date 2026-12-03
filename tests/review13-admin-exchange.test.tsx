import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const Client = (await import("@/app/admin/film-prices/film-prices-client")).default;

function successfulResponses() {
  return vi.fn(async (url: RequestInfo | URL) => Response.json(
    url.toString().includes("gravure-k") ? { parameterSets: [] }
      : url.toString().includes("gravure-y") ? { prices: [] }
        : url.toString().includes("gravure-audit") ? { audit: [], snapshots: [] }
          : { prices: [] },
  ));
}

describe("review 13 exchange rate admin placement", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", successfulResponses());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("puts the exchange field first and keeps the saved key unchanged", async () => {
    const user = userEvent.setup();
    render(<Client />);
    await user.click(screen.getByRole("tab", { name: "グラビアK" }));

    const group = screen.getByRole("heading", { name: "為替レート（100円あたりウォン）" }).closest(".k-source-group")!;
    const exchange = group.querySelector('input')!;
    const copperGroup = screen.getByRole("heading", { name: "銅版・パターン" }).closest(".k-source-group")!;

    expect(group.previousElementSibling).toBeNull();
    expect(group.nextElementSibling).toHaveTextContent("材料・加工（KRWソース）");
    expect(exchange).toHaveValue("800");
    expect(group).toHaveTextContent("為替レート（100円＝〇ウォン）");
    expect(group).not.toHaveTextContent("銅版最小直径");
  });
});
