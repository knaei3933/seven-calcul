import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Blob as NodeBlob } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import QuotePage from "@/app/quote/quote-client";
import { calculatePouchCost, type CalculationInput, type CostResult } from "@/lib/calculation";
import { defaultParameters } from "@/lib/constants";
import { readDigitalQuotationSale } from "@/lib/digital-quotation-sale";
import { buildQuotationPdfFileName } from "@/lib/film-quotation";
import { buildQuotationDraft, buildRecalculatedQuotationDraft, QUOTATION_DRAFT_KEY } from "@/lib/quotation-draft";
import { calculateAutomaticQuotation, GRAVURE_SALES_LINE_FIELDS } from "@/lib/quotation-pricing";
import { quotationRevisionPayload } from "@/lib/quotation-history";
import { QUOTATION_RESTORE_KEY, SIMULATOR_STALE_STATUS_KEY, type QuotationRecord, type QuotationRecordInput } from "@/lib/quotation-shared";
import type { ReturnedPublicProjection } from "@/lib/gravure-price-store";
import { defaultGravureYSupplierRows } from "@/lib/sasche-gravure";
import { formatCurrency } from "@/lib/serialization";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const { serializeQuotationPreviewMock } = vi.hoisted(() => ({
  serializeQuotationPreviewMock: vi.fn(),
}));

vi.mock("@/lib/quote-preview-svg", () => ({
  serializeQuotationPreviewToHtmlDocument: serializeQuotationPreviewMock,
}));

const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const pdfBlob = new Blob(["%PDF-1.7\n"], { type: "application/pdf" });

function jsonResponseForPreviewOr(fetchMock: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === "/api/quotations/preview-pdf" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { html?: unknown; fitScale?: unknown };
      expect(body.html).toContain('id="quote-preview"');
      expect(body.fitScale).toBeGreaterThanOrEqual(0.82);
      return new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf" } });
    }
    return fetchMock(url, init);
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function fillRequiredIssueFields(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByTestId("fill-test-data"));
  await waitFor(() => expect(screen.getByTestId("save-history")).toBeEnabled());
}

async function issueQuotation(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  render(<QuotePage />);
  await fillRequiredIssueFields(user);
  await user.click(screen.getByTestId("save-history"));
  await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
  expect(screen.getByTestId("save-history")).toHaveTextContent("発行済");
}

function digitalIssueDraft(connectedChambers: 1 | 2, targetMargin: string) {
  const request: CalculationInput = {
    spec: {
      sizeKey: "tube-50x90", fillMlPerChamber: "3", connectedChambers,
      fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
      bulkUnitPrice: "0", skuCount: 1,
    },
    quantity: "50000", printingMethod: "digital", parameters: defaultParameters, targetMargins: [targetMargin],
    recommendationMode: true, selectedCandidateId: "", selectedCandidateTargetMargins: [targetMargin],
  };
  return buildRecalculatedQuotationDraft(calculatePouchCost(request), request, {
    quotationNumber: "", skuNames: ["テスト製品"], targetMargin, filmComposition: "PET12+AL7+PET12+LLDPE50",
  });
}

describe("quotation issuance canonical PDF", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.resetAllMocks();
    serializeQuotationPreviewMock.mockImplementation(() => (
      `<!doctype html><html lang="ja"><body><article id="quote-preview"></article></body></html>`
    ));
    vi.stubGlobal("fetch", vi.fn());
    // テスト用入力だけの見積は利益0円なので、発行前の確認には同意する。
    vi.stubGlobal("confirm", vi.fn(() => true));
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

  it("asks before issuing below cost and issues only after confirmation", async () => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) !== "/api/quotations") throw new Error(`unexpected fetch: ${String(url)}`);
      const body = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      return jsonResponse({ record: { id: 1, quotationNumber: body.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal("confirm", confirm);
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);
    await user.clear(screen.getByTestId("panel-price-input"));
    await user.type(screen.getByTestId("panel-price-input"), "1");
    await user.tab();

    await user.click(screen.getByTestId("save-history"));
    expect(confirm).toHaveBeenCalledWith("原価を下回っています。このまま発行しますか？");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("save-history")).toBeEnabled();

    confirm.mockReturnValue(true);
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not ask for confirmation when the sale is above cost", async () => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      return jsonResponse({ record: { id: 1, quotationNumber: body.quotationNumber }, created: true }, 201);
    }));
    const confirm = vi.fn();
    vi.stubGlobal("confirm", confirm);
    await issueQuotation(userEvent.setup());
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the server reason when the sale approval is refused for the tax", async () => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(async (url: RequestInfo | URL) => {
      if (String(url) !== "/api/quotations/sale-price-approval") throw new Error(`unexpected fetch: ${String(url)}`);
      return jsonResponse({ error: "digital_sales_tax_mismatch", message: "サーバーが返した理由" }, 400);
    }));
    const user = userEvent.setup();
    render(<QuotePage salePriceApprovalAccess />);
    await fillRequiredIssueFields(user);
    const taxCell = screen.getByLabelText("消費税");
    await user.clear(taxCell);
    await user.type(taxCell, "1");
    await user.tab();
    await user.click(screen.getByTestId("save-history"));
    expect(await screen.findByText("サーバーが返した理由", { exact: false })).toBeInTheDocument();
  });

  it.each([
    { connected: 1, margin: "0.3" },
    { connected: 1, margin: "0.35" },
    { connected: 2, margin: "0.3" },
    { connected: 2, margin: "0.35" },
  ] as const)("issues and restores automatic digital $connected/$margin without requesting administrator approval", async ({ connected, margin }) => {
    const draft = digitalIssueDraft(connected, margin);
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(draft));
    const issued: QuotationRecordInput[] = [];
    const fetchMock = jsonResponseForPreviewOr(async (url, init) => {
      if (String(url) === "/api/quotations/sale-price-approval") return jsonResponse({ approval: "unused-approval" });
      if (String(url) !== "/api/quotations") throw new Error(`unexpected fetch: ${String(url)}`);
      const body = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      issued.push(body);
      return jsonResponse({ record: { id: issued.length, quotationNumber: body.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<QuotePage salePriceApprovalAccess />);
    await fillRequiredIssueFields(user);
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");

    cleanup();
    const original = issued[0];
    sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify({
      ...original.payload, quotationNumber: "", revisionOf: original.quotationNumber, copperColorCount: "1",
    }));
    render(<QuotePage salePriceApprovalAccess initialQuotationNumber="S7-DIGITAL-REVISION" />);
    await waitFor(() => expect(screen.getByTestId("save-history")).toBeEnabled());
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");

    expect(issued).toHaveLength(2);
    for (const quote of issued) {
      expect(quote.payload).toMatchObject({ copperColorCount: "0", copperUnitDisplay: "0", copperAmountDisplay: "0" });
      expect(quote.payload).not.toHaveProperty("digitalSalePriceApproval");
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/quotations/sale-price-approval");
  });

  it("approves a directly edited tax-inclusive total using the server's rounded tax", async () => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    const fetchMock = jsonResponseForPreviewOr(async (url, init) => {
      if (String(url) === "/api/quotations/sale-price-approval") {
        const sale = readDigitalQuotationSale(JSON.parse(String(init?.body)));
        return sale ? jsonResponse({ approval: "test-approval" }) : jsonResponse({ error: "invalid_sale_price_approval" }, 400);
      }
      if (String(url) !== "/api/quotations") throw new Error(`unexpected fetch: ${String(url)}`);
      const body = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      expect(body).toMatchObject({
        subtotal: "600001", tax: "60000", grandTotal: "660001",
        payload: { digitalSalePriceApproval: "test-approval" },
      });
      return jsonResponse({ record: { id: 1, quotationNumber: body.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<QuotePage salePriceApprovalAccess />);
    await fillRequiredIssueFields(user);
    const total = screen.getByRole("textbox", { name: "合計" });
    total.textContent = "660001";
    fireEvent.blur(total);
    expect(screen.getByRole("textbox", { name: "小計" })).toHaveTextContent(formatCurrency("600001", 0));
    expect(screen.getByRole("textbox", { name: "消費税" })).toHaveTextContent(formatCurrency("60000", 0));
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");
  });

  it.each([
    { name: "same gross", field: "合計", entry: "660001", legacy: false },
    { name: "same subtotal", field: "小計", entry: "600001", legacy: false },
    { name: "same legacy subtotal", field: "小計", entry: "600000", legacy: true },
    { name: "same legacy adjustment at display precision", field: "端数調整", entry: null, legacy: true },
    { name: "same legacy processing amount at display precision", field: "充填・加工金額", entry: null, legacy: true },
    { name: "same legacy film meter price", field: "フィルム販売m単価", entry: null, legacy: true },
    { name: "same legacy quantity without separators", field: "充填・加工数量", entry: "50000", legacy: true },
    { name: "same legacy film length", field: "フィルム発注長さ", entry: null, legacy: true },
    { name: "different gross with the same legacy subtotal", field: "合計", entry: "660000", legacy: true, changesTax: true },
  ])("preserves the sales lines after entering $name on restore", async ({ field, entry, legacy, changesTax }) => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    const issued: QuotationRecordInput[] = [];
    const fetchMock = jsonResponseForPreviewOr(async (url, init) => {
      if (String(url) === "/api/quotations/sale-price-approval") {
        const sale = readDigitalQuotationSale(JSON.parse(String(init?.body)), legacy ? archived : undefined);
        return sale ? jsonResponse({ approval: "test-approval" }) : jsonResponse({ error: "invalid_sale_price_approval" }, 400);
      }
      if (String(url) !== "/api/quotations") throw new Error(`unexpected fetch: ${String(url)}`);
      const body = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      issued.push(body);
      return jsonResponse({ record: { id: issued.length, quotationNumber: body.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const edit = (name: string, value: string | null) => {
      const textbox = screen.getByRole("textbox", { name });
      const displayed = textbox.textContent!.replace(/[^\d.\-]/g, "");
      textbox.textContent = value ?? (textbox.textContent === displayed ? `0${displayed}` : displayed);
      fireEvent.blur(textbox);
    };

    let archived: (typeof issued)[number] | undefined;
    render(<QuotePage salePriceApprovalAccess />);
    await fillRequiredIssueFields(user);
    edit(legacy ? "小計" : "合計", legacy ? "600000" : "660001");
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");
    const [current] = issued;
    expect(current.subtotal).toBe(legacy ? "600000" : "600001");
    const original = legacy ? {
      ...current, tax: "60001", grandTotal: "660001",
      payload: { ...current.payload, taxDisplay: "60001", grandTotalDisplay: "660001" },
    } : current;
    archived = original;

    cleanup();
    sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify({
      ...original.payload, quotationNumber: "", revisionOf: original.quotationNumber,
    }));
    render(<QuotePage salePriceApprovalAccess initialQuotationNumber="S7-SAME-AMOUNT" />);
    await waitFor(() => expect(screen.getByTestId("save-history")).toBeEnabled());
    edit(field, entry);
    expect(screen.getByRole("textbox", { name: "合計" })).toHaveTextContent(formatCurrency(changesTax ? "660000" : original.grandTotal, 0));
    await user.click(screen.getByTestId("save-history"));
    await screen.findByTestId("issue-success");

    const fields = [...GRAVURE_SALES_LINE_FIELDS.map(([field]) => field), "adjustmentDisplay"];
    expect(issued[1]).toMatchObject({
      subtotal: original.subtotal,
      tax: changesTax ? "60000" : original.tax,
      grandTotal: changesTax ? "660000" : original.grandTotal,
      pricePerPiece: original.pricePerPiece,
      payload: Object.fromEntries(fields.map((field) => [field, original.payload[field]])),
    });
  });

  it("keeps the prior amounts and shows an error for a total skipped by yen tax rounding", async () => {
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(digitalIssueDraft(1, "0.3")));
    render(<QuotePage salePriceApprovalAccess />);
    const total = screen.getByRole("textbox", { name: "合計" });
    const previousTotal = total.textContent;
    const previousSubtotal = screen.getByRole("textbox", { name: "小計" }).textContent;
    total.textContent = "660005";
    fireEvent.blur(total);
    expect(total.textContent).toBe(previousTotal);
    expect(screen.getByRole("textbox", { name: "小計" }).textContent).toBe(previousSubtotal);
    expect(screen.getByTestId("save-error")).toHaveTextContent("この税込合計は設定した税率では入力できません");
  });

  it.each([
    { margin: "0.25", connected: 1, quantity: "30000" },
    { margin: "0.35", connected: 1, quantity: "30000" },
    { margin: "0.375", connected: 2, quantity: "50001" },
  ] as const)("keeps the $connected-chamber gravure margin $margin and printed prices after restore", async ({ margin, connected, quantity }) => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: connected,
        fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
        bulkUnitPrice: "0", skuCount: 1,
      },
      quantity,
      printingMethod: "gravure",
      gravureYRows: defaultGravureYSupplierRows().map((row) => ({
        ...row, supplierUnitPriceYenPerM: "110", effectiveFrom: "2026-10-01", effectiveTo: "2099-12-31",
      })),
      targetMargins: [margin],
    });
    const quote = calculateAutomaticQuotation(result, margin)!;
    if (connected === 1) expect(Number(quote.display.filmUnit)).toBeLessThan(200);
    if (connected === 2) expect(quote.subtotal.isInteger()).toBe(false);
    const draft = buildQuotationDraft(result, {
      quotationNumber: "", sourceHash: result.audit.resultJsonSha256, resultHash: result.audit.resultJsonSha256,
      widthMm: "60", lengthMm: "80", connected: String(connected), skuNames: ["テスト製品"], targetMargin: margin,
      printingMethod: "gravure", filmComposition: "PET12+AL7+PET12+LLDPE50μ", parameters: defaultParameters,
      lossRate: defaultParameters.lossRate, bulkUnitPrice: "0", webWidthMm: 556, lanes: 4, pitchMm: "86",
      pitchAddMm: "6", prodMultiplier: 6, colorCount: 4,
    });
    const publicProjection = { printingMethod: "gravure", quantity, connectedChambers: connected };
    const pricingSnapshot = {
      id: "test-snapshot", sha256: "a".repeat(64), publicProjectionHash: "b".repeat(64),
      publicProjection,
    };
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify({ ...draft, pricingSnapshot }));
    const issued: QuotationRecordInput[] = [];
    const previewDocuments: string[] = [];
    serializeQuotationPreviewMock.mockImplementation((preview: HTMLElement) => {
      const html = `<!doctype html><html lang="ja"><body>${preview.outerHTML}</body></html>`;
      previewDocuments.push(html);
      return html;
    });
    const fetchMock = jsonResponseForPreviewOr(async (url, init) => {
      if (String(url) !== "/api/quotations") throw new Error(`unexpected fetch: ${String(url)}`);
      const formData = init?.body as FormData;
      const payload = JSON.parse(String(formData.get("payload"))) as QuotationRecordInput;
      issued.push(payload);
      expect(formData.get("pdf")).toBeInstanceOf(Blob);
      return jsonResponse({ record: { id: issued.length, quotationNumber: payload.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    await issueQuotation(user);
    const original = issued[0];
    const originalMarginText = screen.getByTestId("gravure-actual-margin").textContent;
    const printedTotals = (html: string) => {
      const document = new DOMParser().parseFromString(html, "text/html");
      return ["小計", "消費税", "合計"].map((label) => document.querySelector(`[aria-label="${label}"]`)?.textContent);
    };
    expect(original).toMatchObject({
      targetMargin: margin, subtotal: quote.display.subtotal,
      payload: { fillingUnitDisplay: quote.display.fillingUnit, filmUnitDisplay: quote.display.filmUnit },
    });

    cleanup();
    sessionStorage.removeItem(QUOTATION_DRAFT_KEY);
    sessionStorage.setItem(SIMULATOR_STALE_STATUS_KEY, "input-changed");
    sessionStorage.setItem("pouch-active-quotation-revision-v1", JSON.stringify({ form: { targetMargin: "0.4" } }));
    const { quotationNumber, ...revision } = original.payload;
    const marginBase = quote.gravureMargin!;
    // The server stores exact aggregate costs in snapshot-backed quotations without a checklist.
    const storedSnapshotCosts = connected === 2 ? {
      calculationChecklistSnapshot: undefined,
      calculationFilmTotal: undefined,
      fillingCostPerPiece: quote.processingCostPerPiece.toString(),
      pricingFillingCostPerPiece: quote.pricingFillingCostPerPiece.toString(),
      gravureMarginBase: {
        processingCostTotal: marginBase.processingCostTotal.toString(),
        filmCostTotal: marginBase.filmCostTotal.toString(),
      },
    } : {};
    sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify({
      ...revision,
      revisionOf: quotationNumber,
      ...publicProjection,
      ...storedSnapshotCosts,
      pricingSnapshotJson: "",
      pricingSnapshot,
    }));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("gravure-actual-margin").textContent).toBe(originalMarginText));
    expect(screen.getByRole("textbox", { name: "小計" })).toHaveTextContent(formatCurrency(original.subtotal, 0));
    cleanup();
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("gravure-actual-margin").textContent).toBe(originalMarginText));
    await fillRequiredIssueFields(user);
    await user.click(screen.getByTestId("save-history"));
    await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
    expect(issued[1]).toMatchObject({
      targetMargin: margin, subtotal: original.subtotal, tax: original.tax, grandTotal: original.grandTotal,
      payload: { pricingSnapshot: { publicProjection: { publicProjectionHash: "b".repeat(64) } } },
    });
    expect(previewDocuments).toHaveLength(2);
    for (const html of previewDocuments) {
      expect(printedTotals(html)).toEqual([
        formatCurrency(original.subtotal, 0), formatCurrency(original.tax, 0), formatCurrency(original.grandTotal, 0),
      ]);
      expect(html).toContain(formatCurrency(quote.display.filmUnit, 1));
      expect(html).not.toContain("目標利益率");
    }
  });

  it("blocks gravure issuance when lines differ from the automatic ①+②+③ pricing and can reset them (M-1)", async () => {
    const result = calculatePouchCost({
      spec: {
        sizeKey: "round-60x80", fillMlPerChamber: "3", connectedChambers: 1,
        fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
        bulkUnitPrice: "0", skuCount: 1,
      },
      quantity: "30000",
      printingMethod: "gravure",
      parameters: { productionSpeedPerMinute: "80" },
      targetMargins: ["0.3"],
    });
    const quote = calculateAutomaticQuotation(result, "0.3")!;
    const draft = buildQuotationDraft(result, {
      quotationNumber: "", sourceHash: result.audit.resultJsonSha256, resultHash: result.audit.resultJsonSha256,
      widthMm: "60", lengthMm: "80", connected: "1", skuNames: ["テスト製品"], targetMargin: "0.3",
      printingMethod: "gravure", filmComposition: "PET12+AL7+PET12+LLDPE50μ", parameters: defaultParameters,
      lossRate: defaultParameters.lossRate, bulkUnitPrice: "0", webWidthMm: 556, lanes: 4, pitchMm: "86",
      pitchAddMm: "6", prodMultiplier: 6, colorCount: 4,
    });
    sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify({
      ...draft,
      quotationNumber: "",
      revisionOf: "S7-OLDRULE",
      // 旧ルールで保存された単価（新ルールの自動計算とは異なる）。
      fillingUnitDisplay: "8.9",
      filmUnitDisplay: "200",
      pricingSnapshot: {
        id: "test-snapshot", sha256: "a".repeat(64), publicProjectionHash: "b".repeat(64),
        publicProjection: { printingMethod: "gravure", quantity: result.quantity },
      },
    }));
    const user = userEvent.setup();
    render(<QuotePage />);
    await user.click(screen.getByTestId("fill-test-data"));
    await waitFor(() => expect(screen.getByTestId("gravure-edited-warning")).toBeVisible());
    expect(screen.getByTestId("gravure-edited-warning")).toHaveTextContent("充填・加工単価");
    expect(screen.getByTestId("save-history")).toBeDisabled();

    await user.click(screen.getByTestId("reset-automatic-pricing"));
    await waitFor(() => expect(screen.queryByTestId("gravure-edited-warning")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("save-history")).toBeEnabled());
    expect(screen.getByTestId("filling-unit-price")).toHaveTextContent(formatCurrency(quote.display.fillingUnit, 1));
    // 実際の①+②+③利益率を画面（PDF外）に表示する: (596,640−417,572.4)÷596,640 = 30.01%。
    expect(screen.getByTestId("gravure-actual-margin")).toHaveTextContent("実利益率 30.01%");
    expect(screen.getByTestId("gravure-actual-margin")).toHaveTextContent("目標 30%");
  });

  it("shows the stale warning during a revision when the simulator changed (L-2)", async () => {
    sessionStorage.setItem(SIMULATOR_STALE_STATUS_KEY, "input-changed");
    sessionStorage.setItem("pouch-active-quotation-revision-v1", JSON.stringify({ form: { targetMargin: "0.3" } }));
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("stale-quote-warning")).toHaveTextContent("修正発行中にシミュレーターの条件が変わりました"));
  });

  it("explains that a changed gravure margin needs recalculation before quoting (L-1)", async () => {
    sessionStorage.setItem(SIMULATOR_STALE_STATUS_KEY, "margin-not-recalculated");
    render(<QuotePage />);
    await waitFor(() => expect(screen.getByTestId("stale-quote-warning")).toHaveTextContent("選択したプランを再計算"));
  });

  it("preserves simulator provenance when an archived digital quote is restored and the page reloads", async () => {
    const calculationRequest: CalculationInput = {
      spec: {
        sizeKey: "tube-50x90", fillMlPerChamber: "3", connectedChambers: 2,
        fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
        bulkUnitPrice: "0", skuCount: 1,
      },
      quantity: "50000",
      printingMethod: "digital",
      parameters: defaultParameters,
      recommendationMode: true,
      selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.35"],
      targetMargins: ["0.35"],
    };
    const result = calculatePouchCost(calculationRequest);
    const resultHash = result.audit.resultJsonSha256;
    const draft = buildQuotationDraft(result, {
      quotationNumber: "", sourceHash: resultHash, resultHash, widthMm: "50", lengthMm: "90",
      connected: "2", skuNames: ["製品A"], targetMargin: "0.35", printingMethod: "digital",
      filmComposition: "PET12+AL7+PET12+LLDPE50", webWidthMm: 476, lanes: 4, pitchMm: "98",
      pitchAddMm: "8", prodMultiplier: 1, colorCount: 4, calculationRequest,
      lossRate: defaultParameters.lossRate, bulkUnitPrice: "0",
    });
    sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify({
      ...draft, skuNames: ["製品A"], revisionOf: "S7-ORIGINAL",
    }));
    render(<QuotePage />);
    cleanup();

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      return jsonResponse({ record: { id: 123, quotationNumber: payload.quotationNumber }, created: true }, 201);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    await issueQuotation(userEvent.setup());
    const formData = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(JSON.parse(String(formData.get("payload")))).toMatchObject({
      revisionOf: "S7-ORIGINAL",
      resultHash,
      targetMargin: "0.35",
      payload: {
        calculationRequest,
        calculationChecklistSnapshot: JSON.parse(JSON.stringify(draft.calculationChecklistSnapshot)),
      },
    });
  });

  it("recalculates a legacy digital draft before allowing the user to issue it", async () => {
    const request: CalculationInput = {
      spec: {
        sizeKey: "tube-50x90", fillMlPerChamber: "3", connectedChambers: 2,
        fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
        bulkUnitPrice: "0", skuCount: 1,
      },
      quantity: "50000", printingMethod: "digital", recommendationMode: true, selectedCandidateId: "",
      selectedCandidateTargetMargins: ["0.35"], targetMargins: ["0.35"],
    };
    const filmUnitPrices = { ...defaultParameters.filmUnitPrices, lte570: { ...defaultParameters.filmUnitPrices.lte570, "500": "405" } };
    const result = calculatePouchCost({ ...request, parameters: { filmUnitPrices } });
    const draft = buildQuotationDraft(result, {
      quotationNumber: "", sourceHash: result.audit.resultJsonSha256, resultHash: result.audit.resultJsonSha256,
      widthMm: "50", lengthMm: "90", connected: "2", skuNames: ["製品A"], targetMargin: "0.35",
      printingMethod: "digital", filmComposition: "PET12+AL7+PET12+LLDPE50", webWidthMm: 476,
      lanes: 4, pitchMm: "98", pitchAddMm: "8", prodMultiplier: 1, colorCount: 4,
      lossRate: defaultParameters.lossRate, bulkUnitPrice: "0",
    });
    sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify({ ...draft, calculationRequest: request }));
    const submit = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === "/api/calculate") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ spec: request.spec, parameters: {} });
        return jsonResponse({ result });
      }
      const payload = JSON.parse(String((init?.body as FormData).get("payload"))) as QuotationRecordInput;
      expect(payload.payload.calculationRequest).toMatchObject({ parameters: { filmUnitPrices } });
      expect(payload.payload.calculationChecklistSnapshot).toMatchObject({ resultHash: result.audit.resultJsonSha256 });
      return jsonResponse({ record: { id: 123, quotationNumber: payload.quotationNumber } }, 201);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(submit));
    const user = userEvent.setup();
    render(<QuotePage />);
    await user.click(screen.getByTestId("fill-test-data"));
    expect(screen.getByTestId("digital-recalculation-warning")).toBeVisible();
    expect(screen.getByTestId("save-history")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "現行の単価で再計算" }));
    await waitFor(() => expect(screen.getByTestId("save-history")).toBeEnabled());
    await user.click(screen.getByTestId("save-history"));
    await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
    expect(submit.mock.calls.map(([url]) => url)).toEqual(["/api/calculate", "/api/quotations"]);
  });

  describe("gravure revision with stored quotation records", () => {
    let dbDirectory: string;
    let cookie: string;

    beforeAll(async () => {
      dbDirectory = await mkdtemp(join(tmpdir(), "gravure-quote-revision-"));
      vi.stubEnv("POUCH_QUOTATION_DB", join(dbDirectory, "quotes.db"));
      const { createSession, createUser } = await import("@/lib/auth-store");
      const author = await createUser({
        email: "revision-test@727.co.jp", password: "local-test-password", name: "Revision Test", role: "user",
      });
      cookie = `pouch_session=${(await createSession(author.id)).token}`;
    });

    afterAll(async () => {
      const { resetSqlClientForTest } = await import("@/lib/db");
      await resetSqlClientForTest();
      vi.unstubAllEnvs();
      await rm(dbDirectory, { recursive: true, force: true });
    });

    const combinations = (["K", "Y"] as const).flatMap((route) => ([1, 2] as const).flatMap((chambers) => (
      ["0.3", "0.35"].map((margin) => ({ route, chambers, margin }))
    )));

    it.each(combinations)("reissues $route, $chambers chambers, $margin with identical stored prices", async ({ route, chambers, margin }) => {
      const { POST: calculatePost } = await import("@/app/api/calculate/route");
      const { POST: issuePost } = await import("@/app/api/quotations/route");
      const request: CalculationInput = {
        spec: {
          sizeKey: "tube-50x90", fillMlPerChamber: "3", connectedChambers: chambers,
          fillingMethod: "hopper", fillingLanes: 4, colorCount: 4, isCustom: false,
          bulkUnitPrice: "0.14", skuCount: 1,
        },
        quantity: "50000", printingMethod: "digital", recommendationMode: true,
        selectedCandidateId: "", selectedCandidateTargetMargins: [margin], targetMargins: [margin],
      };
      const calculate = (body: CalculationInput) => calculatePost(new Request("http://localhost/api/calculate", {
        method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      const candidatesResponse = await calculate(request);
      expect(candidatesResponse.status).toBe(200);
      const { candidates } = await candidatesResponse.json();
      const candidate = candidates.find((item: { route: string }) => item.route === route);
      expect(candidate).toBeDefined();
      const selectedResponse = await calculate({ ...request, selectedCandidateId: candidate.id });
      expect(selectedResponse.status).toBe(200);
      const { result, returnedProjection } = await selectedResponse.json() as { result: CostResult; returnedProjection: ReturnedPublicProjection };
      const draft = buildQuotationDraft(result, {
        quotationNumber: "", sourceHash: result.audit.resultJsonSha256, resultHash: result.audit.resultJsonSha256,
        widthMm: "50", lengthMm: "90", connected: String(chambers), skuNames: ["製品A"], targetMargin: margin,
        printingMethod: "gravure", filmComposition: "PET12+AL7+PET12+LLDPE50", webWidthMm: 476,
        lanes: 4, pitchMm: "98", pitchAddMm: "8", prodMultiplier: 1, colorCount: 4,
        lossRate: defaultParameters.lossRate, bulkUnitPrice: "0.14",
        pricingSnapshot: { ...returnedProjection.pricingSnapshot, publicProjection: returnedProjection },
      });
      sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(draft));

      const records: QuotationRecord[] = [];
      vi.stubGlobal("fetch", jsonResponseForPreviewOr(async (_url, init) => {
        const form = init?.body as FormData;
        const pdf = new File(["%PDF-atomic"], "quotation.pdf", { type: "application/pdf" });
        Object.defineProperty(pdf, "arrayBuffer", { value: () => new NodeBlob(["%PDF-atomic"]).arrayBuffer() });
        form.set("pdf", pdf);
        const response = await issuePost({
          headers: new Headers({ cookie, "content-type": "multipart/form-data" }), formData: async () => form,
        } as Request);
        const body = await response.clone().json();
        expect(response.status, JSON.stringify(body.fields ?? body.error ?? "")).toBe(201);
        expect(body.pdf.saved).toBe(true);
        records.push(body.record as QuotationRecord);
        return response;
      }));
      const user = userEvent.setup();
      await issueQuotation(user);
      const original = records[0];
      expect(original.payload.calculationChecklistSnapshot).toBeUndefined();
      expect(original.payload.gravureMarginBase).toMatchObject({
        filmCostTotal: result.costComponents.film,
      });
      expect(Number(original.payload.bulkUnitDisplay)).toBeGreaterThan(0);
      cleanup();

      sessionStorage.setItem(QUOTATION_RESTORE_KEY, JSON.stringify(quotationRevisionPayload(original)));
      render(<QuotePage initialQuotationNumber={`S7-REVISION-${route}-${chambers}-${margin}`} />);
      cleanup();
      render(<QuotePage initialQuotationNumber={`S7-REVISION-${route}-${chambers}-${margin}`} />);
      expect(screen.queryByTestId("gravure-edited-warning")).not.toBeInTheDocument();
      expect(screen.getByTestId("save-history")).toBeEnabled();
      if (route === "Y" && chambers === 2 && margin === "0.35") {
        const fillingAmount = screen.getByRole("textbox", { name: "充填・加工金額" });
        fillingAmount.textContent = "100000";
        fireEvent.blur(fillingAmount);
        expect(screen.getByTestId("save-history")).toBeDisabled();
        await user.click(screen.getByTestId("reset-automatic-pricing"));
        expect(screen.getByTestId("save-history")).toBeEnabled();
      }
      await user.click(screen.getByTestId("save-history"));
      await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
      const revision = records[1];
      expect(revision.quotationNumber).not.toBe(original.quotationNumber);
      expect(revision).toMatchObject({ subtotal: original.subtotal, tax: original.tax, grandTotal: original.grandTotal, targetMargin: margin });
      for (const [field] of GRAVURE_SALES_LINE_FIELDS) expect(revision.payload[field]).toBe(original.payload[field]);
    });
  });

  it("sends and reports success only from one atomic multipart issuance request", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations") {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(FormData);
        const formData = init?.body as FormData;
        const payload = JSON.parse(String(formData.get("payload")));
        expect(String(payload.quotationNumber)).toMatch(/^S7-[A-Z0-9]+$/);
        const quotationNumber = String(payload.quotationNumber);
        const file = formData.get("pdf") as File;
        expect(file.name).toBe(buildQuotationPdfFileName({
          issueDate: String(payload.issueDate),
          productName: String(payload.productName),
          customerName: String(payload.customerName),
        }));
        expect(file.name).toContain(quotationNumber === "" ? "無題" : "お見積書_");
        expect(file.size).toBeGreaterThan(0);
        return jsonResponse({
          record: { id: 123, quotationNumber },
          created: true,
          pdf: { saved: true, sha256: "a".repeat(64), size: pdfBytes.byteLength },
        }, 201);
      }
      throw new Error(`unexpected fetch: ${target}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);

    fireEvent.click(screen.getByTestId("save-history"));
    await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
    expect(screen.queryByTestId("save-error")).not.toBeInTheDocument();
    expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/quotations")).toHaveLength(1);
  });
  it("uses quote preview capture without storing a client-visible record first", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations") {
        return jsonResponse({
          record: { id: 321, quotationNumber: "S7-TRANSFORM-001" },
          created: true,
        }, 201);
      }
      if (target.startsWith("/api/quotations/321/pdf") && init?.method === "POST") {
        return jsonResponse({ saved: true, size: pdfBytes.byteLength });
      }
      if (target.startsWith("/api/quotations/321/pdf")) {
        return new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf" } });
      }
      throw new Error(`unexpected fetch: ${target}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);

    await user.click(screen.getByTestId("save-history"));
    await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("issue-success")).toBeVisible());
    await waitFor(() => expect(document.getElementById("quote-pdf-capture-host")).toBeNull());
    expect(document.body.hasAttribute("data-quote-pdf-capture")).toBe(false);
  });

  it("shows a Japanese generation error without creating a quotation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);
    serializeQuotationPreviewMock.mockRejectedValueOnce(new Error("vector generation failed"));
    await user.click(screen.getByTestId("save-history"));

    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "見積書のA4 PDFを作成できませんでした。もう一度お試しください。",
    ));
    expect(document.getElementById("quote-pdf-capture-host")).toBeNull();
    expect(document.body.hasAttribute("data-quote-pdf-capture")).toBe(false);
    expect(screen.queryByTestId("issue-success")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/quotations")).toHaveLength(0);
    expect(screen.getByTestId("save-history")).toBeEnabled();
  });

  it("does not create a client-visible record when atomic issuance is rejected", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations") {
        return jsonResponse({
          error: "canonical_pdf_already_exists",
          message: "この見積番号のPDFは既に確定しています。修正見積は別の見積番号で発行してください。",
        }, 409);
      }
      throw new Error(`unexpected fetch: ${target} ${init?.method ?? "GET"}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);

    await user.click(screen.getByTestId("save-history"));
    await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "この見積番号のPDFは既に確定しています。修正見積は別の見積番号で発行してください。",
    ));
    const issuanceCalls = fetchMock.mock.calls.filter(([url]) => String(url) === "/api/quotations");
    expect(issuanceCalls).toHaveLength(1);
    expect(issuanceCalls[0]?.[1]?.method).toBe("POST");
    expect(screen.queryByTestId("issue-success")).not.toBeInTheDocument();
    expect(screen.getByTestId("save-history")).toBeEnabled();
  });

  it("invalidates the prior download association when a later issuance fails", async () => {
    let resolveStoredDownload: (response: Response) => void = () => {};
    let issuanceCount = 0;
    let storedDownloadCount = 0;
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations" && init?.method === "POST") {
        issuanceCount += 1;
        if (issuanceCount === 1) {
          return jsonResponse({
            record: { id: 456, quotationNumber: "S7-STALE-001" },
            created: true,
          }, 201);
        }
        return jsonResponse({
          error: "canonical_pdf_already_exists",
          message: "この見積番号のPDFは既に確定しています。",
        }, 409);
      }
      if (target === "/api/quotations/456/pdf" && !init?.method) {
        storedDownloadCount += 1;
        return new Promise<Response>((resolve) => {
          resolveStoredDownload = resolve;
        });
      }
      throw new Error(`unexpected fetch: ${target} ${init?.method ?? "GET"}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    await issueQuotation(user);

    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:first-success"),
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    try {
      fireEvent.click(screen.getByTestId("print-pdf"));
      resolveStoredDownload(new Response(pdfBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent("S7-STALE-001.pdf")}`,
        },
      }));
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
    } finally {
      anchorClick.mockRestore();
      Object.defineProperty(URL, "createObjectURL", {
        value: originalCreateObjectURL,
        configurable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: originalRevokeObjectURL,
        configurable: true,
      });
    }

    await user.click(screen.getByTestId("save-history"));
    expect(sessionStorage.getItem("pouch-last-checklist-url-v1")).toBeNull();
    await waitFor(() => expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "この見積番号のPDFは既に確定しています。",
    ));

    await user.click(screen.getByTestId("print-pdf"));
    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "PDFは発行後に保存されます。先に「見積書を発行」してください。",
    ));
    expect(issuanceCount).toBe(2);
    expect(storedDownloadCount).toBe(1);
  });
  it("downloads the exact issuance PDF after later quote edits without regenerating it", async () => {
    let resolveStoredDownload: (response: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations") {
        return jsonResponse({
          record: { id: 789, quotationNumber: "S7-CANONICAL-004" },
          created: true,
        }, 201);
      }
      if (target.startsWith("/api/quotations/789/pdf") && !init?.method) {
        return new Promise<Response>((resolve) => {
          resolveStoredDownload = resolve;
        });
      }
      throw new Error(`unexpected fetch: ${target} ${init?.method ?? "GET"}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const user = userEvent.setup();
    await issueQuotation(user);
    // jsdom の BlobはNode 24でもarrayBuffer()を持たないため、ダウンロード実体の
    // 検証だけNode互換Blobに置き換える。発行時のFormData経路は変えない。
    const originalBlob = globalThis.Blob;
    vi.stubGlobal("Blob", NodeBlob);

    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURL = vi.fn((_blob: Blob) => "blob:issued-pdf");
    const revokeObjectURL = vi.fn();
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    try {
      await user.clear(screen.getByLabelText("会社名 ★"));
      await user.type(screen.getByLabelText("会社名 ★"), "編集後株式会社");
      fireEvent.click(screen.getByTestId("print-pdf"));
      fireEvent.click(screen.getByTestId("print-pdf"));
      const getRequest = fetchMock.mock.calls.find(([url, init]) =>
        String(url) === "/api/quotations/789/pdf" && (init as RequestInit | undefined)?.cache === "default",
      );
      expect(getRequest).toBeDefined();
      expect(fetchMock.mock.calls.filter(([url, init]) =>
        String(url) === "/api/quotations/789/pdf" && (init as RequestInit | undefined)?.cache === "default",
      )).toHaveLength(1);
      resolveStoredDownload(new Response(pdfBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent("S7-CANONICAL-004.pdf")}`,
        },
      }));
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
      expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1);
      const issuedBlob = createObjectURL.mock.calls[0]?.[0] as Blob;
      await expect(issuedBlob.arrayBuffer().then((bytes) => Buffer.from(bytes).toString())).resolves.toBe("%PDF");
      expect(anchorClick.mock.instances[0]).toMatchObject({
        download: "S7-CANONICAL-004.pdf",
        href: "blob:issued-pdf",
      });
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:issued-pdf"));
      expect(screen.queryByTestId("save-error")).not.toBeInTheDocument();
    } finally {
      anchorClick.mockRestore();
      Object.defineProperty(URL, "createObjectURL", { value: originalCreateObjectURL, configurable: true });
      Object.defineProperty(URL, "revokeObjectURL", { value: originalRevokeObjectURL, configurable: true });
      vi.stubGlobal("Blob", originalBlob);
    }
  });

  it("uses a clear Japanese error when no issued PDF is available", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const windowPrint = vi.fn();
    vi.stubGlobal("print", windowPrint);
    const user = userEvent.setup();
    render(<QuotePage />);
    await fillRequiredIssueFields(user);

    await user.click(screen.getByTestId("print-pdf"));
    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "PDFは発行後に保存されます。先に「見積書を発行」してください。",
    ));
    expect(serializeQuotationPreviewMock).not.toHaveBeenCalled();
    expect(windowPrint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not regenerate or browser-print when the stored canonical PDF is missing", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === "/api/quotations") {
        return jsonResponse({
          record: { id: 987, quotationNumber: "S7-CANONICAL-005" },
          created: true,
        }, 201);
      }
      if (target.startsWith("/api/quotations/987/pdf") && !init?.method) {
        return jsonResponse({ error: "pdf_not_found" }, 404);
      }
      throw new Error(`unexpected fetch: ${target} ${init?.method ?? "GET"}`);
    });
    vi.stubGlobal("fetch", jsonResponseForPreviewOr(fetchMock));
    const windowPrint = vi.fn();
    vi.stubGlobal("print", windowPrint);
    const user = userEvent.setup();
    await issueQuotation(user);

    await user.click(screen.getByTestId("print-pdf"));
    await waitFor(() => expect(screen.getByTestId("save-error")).toHaveTextContent(
      "発行済みPDFが見つかりません。見積書を再度発行してください。",
    ));
    expect(serializeQuotationPreviewMock).toHaveBeenCalledTimes(1);
    expect(windowPrint).not.toHaveBeenCalled();
  });
});
