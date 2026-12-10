import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Blob as NodeBlob } from "node:buffer";
import QuotePage from "@/app/quote/quote-client";
import { calculatePouchCost, type CalculationInput } from "@/lib/calculation";
import { defaultParameters } from "@/lib/constants";
import { buildQuotationPdfFileName } from "@/lib/film-quotation";
import { buildQuotationDraft, QUOTATION_DRAFT_KEY } from "@/lib/quotation-draft";
import { calculateAutomaticQuotation } from "@/lib/quotation-pricing";
import { QUOTATION_RESTORE_KEY, SIMULATOR_STALE_STATUS_KEY, type QuotationRecordInput } from "@/lib/quotation-shared";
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

describe("quotation issuance canonical PDF", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.resetAllMocks();
    serializeQuotationPreviewMock.mockImplementation(() => (
      `<!doctype html><html lang="ja"><body><article id="quote-preview"></article></body></html>`
    ));
    vi.stubGlobal("fetch", vi.fn());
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
