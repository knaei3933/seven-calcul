import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HistoryClient from "@/app/history/history-client";
import type { AuthenticatedUser } from "@/lib/auth-store";
import { QUOTATION_RESTORE_KEY, type QuotationRecord } from "@/lib/quotation-shared";

const push = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

const currentUser: AuthenticatedUser = {
  id: 2,
  email: "gotou@727.co.jp",
  name: "Gotou",
  role: "user",
  isActive: true,
  createdAt: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-09-20T00:00:00.000Z",
  sessionId: 1,
};

function record(id: number, number: string, creator: { id: number; email: string; name: string }): QuotationRecord {
  return {
    id,
    quotationNumber: number,
    ownerDomain: creator.email.endsWith("@kanei-trade.co.jp")
      ? "kanei"
      : creator.email.endsWith("@727.co.jp") ? "seven" : "unresolved",
    status: "draft",
    issueDate: "2026-09-20",
    validUntil: "2026-10-20",
    customerName: "History Test",
    customerContact: "Tester",
    productName: "History Pouch",
    sizeSummary: "50×90mm / 1連",
    quantity: "10000",
    fillingCostPerPiece: "4",
    filmCostPerPiece: "1",
    filmMeterPrice: "200",
    filmOrderLengthM: "500",
    targetMargin: "0.4",
    taxRatePercent: "10",
    pricePerPiece: "10",
    subtotal: "100000",
    tax: "10000",
    grandTotal: "110000",
    deliveryDate: "",
    paymentTerms: "",
    notes: "",
    calculationVersion: "manual-entry",
    resultHash: "",
    payload: {},
    createdAt: "2026-09-20T00:00:00.000Z",
    updatedAt: "2026-09-20T00:00:00.000Z",
    createdBy: creator,
    updatedBy: null,
    internalApproval: null,
    customerApproval: null,
  };
}

const adminRecord = record(1, "S7-HISTORY-ADMIN", { id: 1, email: "admin@history.test", name: "Admin" });
const ownerRecord = record(2, "S7-HISTORY-OWNER", { id: 2, email: currentUser.email, name: currentUser.name });

describe("quotation history ownership UI", () => {
  beforeEach(() => {
    push.mockClear();
    sessionStorage.clear();
  });

  it("restores the saved gravure margin from the record when a snapshot payload has no margin", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ records: [{
      ...ownerRecord,
      targetMargin: "0.35",
      payload: { printingMethod: "gravure" },
    }] })));
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);
    await user.click(await screen.findByTestId("history-restore"));
    expect(push).toHaveBeenCalledWith("/quote");
    expect(JSON.parse(sessionStorage.getItem(QUOTATION_RESTORE_KEY) ?? "null")).toMatchObject({
      targetMargin: "0.35", printingMethod: "gravure", revisionOf: ownerRecord.quotationNumber,
      quantity: ownerRecord.quantity, filmOrderLengthM: ownerRecord.filmOrderLengthM,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows creator identity, filters by creator, and disables unauthorized controls", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      const selected = target.includes("creatorId=1") ? [adminRecord] : [adminRecord, ownerRecord];
      return Response.json({ records: selected }, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("Admin");
    await screen.findByText("admin@history.test");
    expect(screen.getByText("Admin")).toBeInTheDocument();
    expect(screen.getByText("admin@history.test")).toBeInTheDocument();
    expect(screen.getByLabelText("S7-HISTORY-ADMIN の状態")).toBeDisabled();
    const deleteButtons = screen.getAllByRole("button", { name: "削除" });
    expect(deleteButtons[0]).toBeDisabled();
    expect(deleteButtons[1]).toBeEnabled();

    await user.selectOptions(screen.getByTestId("history-creator"), "1");
    await waitFor(() => expect(screen.queryByText("S7-HISTORY-OWNER")).not.toBeInTheDocument());
    expect(screen.getByRole("option", { name: "Gotou（gotou@727.co.jp）" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("creatorId=1"), { cache: "no-store" });
    vi.unstubAllGlobals();
  });

  it("shows the film quotation alone without the internal profit summary", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? Response.json({ error: "pdf_not_found" }, { status: 404 })
        : Response.json({ records: [adminRecord] }, { status: 200 })
    )));
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    await user.click(screen.getByTestId("film-quote-tab"));

    expect(screen.getByText(/異形パウチ専用フィルム/)).toBeInTheDocument();
    expect(screen.getAllByText("History Test").length).toBeGreaterThan(0);
    expect(screen.queryByText("最終損益サマリー")).not.toBeInTheDocument();
    expect(screen.getByTestId("detail-print-current")).toHaveTextContent("フィルム見積書PDF");

    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    await user.click(screen.getByRole("button", { name: "詳細データ" }));
    expect(screen.getByTestId("data-report-a4")).toBeVisible();
    expect(screen.getByTestId("data-report-a4")).toHaveTextContent("内部管理用");
    expect(screen.getByTestId("detail-print-current")).toHaveTextContent("詳細データPDF");
    await user.click(screen.getByTestId("detail-print-current"));
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    printSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("uses the automatic film PDF filename in the print dialog", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? Response.json({ error: "pdf_not_found" }, { status: 404 })
        : Response.json({ records: [adminRecord] }, { status: 200 })
    )));
    const user = userEvent.setup();
    const previousTitle = document.title;
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    await user.click(screen.getByTestId("film-quote-tab"));

    let titleDuringPrint = "";
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {
      titleDuringPrint = document.title;
    });
    await user.click(screen.getByTestId("detail-print-current"));

    await waitFor(() => expect(titleDuringPrint).toBe("お見積書_History_Pouch(History_Test)_260920"));
    await waitFor(() => expect(document.title).toBe(previousTitle));
    printSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("lets an owner correct a missing customer email on an issued draft", async () => {
    const noEmailRecord = { ...ownerRecord, payload: {} };
    const updatedRecord = {
      ...noEmailRecord,
      payload: { customerEmail: "legacy@example.test" },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      if (target === "/api/quotations/2" && init?.method === "PATCH") {
        expect(JSON.parse(String(init.body))).toEqual({ customerEmail: "legacy@example.test" });
        return Response.json({ record: updatedRecord }, { status: 200 });
      }
      if (target === "/api/quotations/2/pdf") {
        return Response.json({ error: "pdf_not_found" }, { status: 404 });
      }
      if (target === "/api/quotations/2") {
        return Response.json({ record: noEmailRecord }, { status: 200 });
      }
      return Response.json({ records: [noEmailRecord] }, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-OWNER");
    await user.click(screen.getByRole("button", { name: "詳細" }));
    expect(screen.getByTestId("history-customer-email")).toHaveValue("");
    expect(screen.queryByTestId("history-auto-send")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("history-email-edit"));
    await user.type(screen.getByTestId("history-customer-email"), "legacy@example.test");
    await user.click(screen.getByTestId("history-email-save"));

    await waitFor(() => expect(screen.getByTestId("email-message")).toHaveTextContent("宛先メールを更新しました"));
    expect(screen.getByTestId("history-customer-email")).toHaveValue("legacy@example.test");
    expect(screen.getByTestId("history-customer-email")).toHaveProperty("readOnly", true);
    expect(screen.getByTestId("history-auto-send")).toBeInTheDocument();
  });

  it("sends a popup-edited one-time recipient with the quotation email", async () => {
    const emailRecord = {
      ...ownerRecord,
      internalApproval: { approvedAt: "2026-09-21T00:00:00.000Z", approvedBy: null },
      payload: { customerEmail: "stored@example.test" },
    };
    let sentBody: Record<string, unknown> | null = null;
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      if (target.endsWith("/email-draft")) {
        return Response.json({
          to: "stored@example.test",
          subject: "draft subject",
          body: "draft body",
          internalApproved: true,
          quotePdf: { fileName: "quote.pdf", sizeBytes: 100 },
          designLabel: "ラウンド型／50×90mm",
          designAttachments: [
            { fileName: "design.ai", sizeBytes: 100, revision: 1 },
            { fileName: "design.pdf", sizeBytes: 100, revision: 1 },
          ],
        });
      }
      if (target === "/api/quotations/2/send" && init?.method === "POST") {
        sentBody = JSON.parse(String(init.body));
        expect(sentBody).toMatchObject({ to: "manual@example.test", subject: "edited subject" });
        return Response.json({ record: emailRecord, sentTo: "manual@example.test" });
      }
      if (target.endsWith("/pdf")) return Response.json({ error: "pdf_not_found" }, { status: 404 });
      return Response.json({ records: [emailRecord] });
    }));
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-OWNER");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    await user.click(screen.getByTestId("history-mail-link"));
    await waitFor(() => expect(screen.getByTestId("quotation-email-recipient")).toHaveValue("stored@example.test"));
    await user.clear(screen.getByTestId("quotation-email-recipient"));
    await user.type(screen.getByTestId("quotation-email-recipient"), "manual@example.test");
    await user.clear(screen.getByTestId("quotation-email-subject"));
    await user.type(screen.getByTestId("quotation-email-subject"), "edited subject");
    await user.click(screen.getByTestId("quotation-email-send"));

    await waitFor(() => expect(sentBody).not.toBeNull());
    await waitFor(() => expect(screen.getByTestId("email-message")).toHaveTextContent("manual@example.test に送信しました"));
    vi.unstubAllGlobals();
  });

  it("disables the sales contract option until internal approval is recorded", async () => {
    const fetchMock = vi.fn(async () => Response.json({ records: [ownerRecord] }, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<HistoryClient currentUser={currentUser} />);

    const statusSelect = await screen.findByLabelText("S7-HISTORY-OWNER の状態");
    const approvedOption = statusSelect.querySelector('option[value="approved"]');
    expect(approvedOption).toBeDisabled();
    expect(approvedOption).toHaveTextContent("成約（内部承認後に選択可）");
    expect(statusSelect).toHaveAttribute("title", "成約にするには、詳細画面で内部承認を完了してください");
  });

  it("shows why internal approval is unavailable for another Kanei user", async () => {
    const kaneiUser: AuthenticatedUser = {
      ...currentUser,
      id: 99,
      email: "other@kanei-trade.co.jp",
      name: "Other Kanei",
    };
    const approvalRecord = {
      ...ownerRecord,
      payload: { customerEmail: "approval@example.test" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ records: [approvalRecord] }, { status: 200 })));
    render(<HistoryClient currentUser={kaneiUser} />);

    await screen.findByText("S7-HISTORY-OWNER");
    await userEvent.setup().click(screen.getAllByRole("button", { name: "詳細" })[0]);
    const button = await screen.findByTestId("history-internal-approve");
    expect(button).toBeDisabled();
    expect(screen.getByTestId("history-internal-approval-blocked-reason")).toHaveTextContent(
      "この見積書はセブン化学（S7）の担当者のみ操作できます。",
    );
  });

  it("shows owner badges and owner-specific disabled reasons", async () => {
    const kaneiRecord: QuotationRecord = {
      ...ownerRecord,
      id: 3,
      quotationNumber: "KT-HISTORY-OWNER",
      ownerDomain: "kanei",
      createdBy: { id: 4, email: "creator@kanei-trade.co.jp", name: "Kanei Creator" },
      status: "sent",
      internalApproval: { approvedAt: "2026-09-21T00:00:00.000Z", approvedBy: null },
      payload: { customerEmail: "kanei-customer@example.test" },
    };
    const unresolvedRecord: QuotationRecord = {
      ...ownerRecord,
      id: 5,
      quotationNumber: "UN-HISTORY-OWNER",
      ownerDomain: "unresolved",
      createdBy: { id: 6, email: "legacy@old.test", name: "Legacy Creator" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      records: [kaneiRecord, ownerRecord, unresolvedRecord],
    }, { status: 200 })));
    render(<HistoryClient currentUser={currentUser} />);

    const badges = await screen.findAllByTestId("history-quote-owner-badge");
    expect(badges.map((badge) => badge.textContent)).toEqual(["KT", "S7", "未解決"]);
    const kaneiRow = badges[0]!.closest("tr")!;
    const unresolvedRow = badges[2]!.closest("tr")!;
    const kaneiReason = "この見積書は金井貿易（KT）の担当者のみ操作できます。";
    const unresolvedReason = "所有会社が未解決のため、この操作は実行できません。";
    expect(screen.getByLabelText("KT-HISTORY-OWNER の状態")).toBeDisabled();
    expect(screen.getByLabelText("KT-HISTORY-OWNER の状態")).toHaveAttribute("title", kaneiReason);
    expect(kaneiRow.querySelector('[data-testid="history-restore"]')).toHaveAttribute("title", kaneiReason);
    expect(unresolvedRow.querySelector('[aria-label="UN-HISTORY-OWNER の状態"]')).toBeDisabled();
    expect(unresolvedRow.querySelector('[aria-label="UN-HISTORY-OWNER の状態"]')).toHaveAttribute("title", unresolvedReason);

    await userEvent.setup().click(kaneiRow.querySelector<HTMLButtonElement>('button:first-child')!);
    const customerButton = await screen.findByTestId("history-customer-approval-record");
    expect(customerButton).toBeDisabled();
    expect(screen.getByTestId("history-customer-approval-blocked-reason")).toHaveTextContent(kaneiReason);
  });

  it("allows internal approval for a matching Seven responsible user", async () => {
    const sevenUser: AuthenticatedUser = {
      ...currentUser,
      email: "other@727.co.jp",
      name: "Other Seven",
    };
    const pendingSampleRecord = {
      ...ownerRecord,
      payload: {
        customerEmail: "approval@example.test",
        sampleBulkConfirmation: {
          required: true,
          status: "pending" as const,
          sampleQuantityMl: "5000",
          receivedMl: null,
          receivedAt: null,
          confirmedAt: null,
          note: "",
        },
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ records: [pendingSampleRecord] }, { status: 200 })));
    render(<HistoryClient currentUser={sevenUser} />);

    await screen.findByText("S7-HISTORY-OWNER");
    await userEvent.setup().click(screen.getAllByRole("button", { name: "詳細" })[0]);
    const button = await screen.findByTestId("history-internal-approve");
    expect(button).toBeEnabled();
    expect(screen.queryByTestId("history-internal-approval-blocked-reason")).not.toBeInTheDocument();
  });

  it("shows the sales contract action for an internally approved draft without customer approval", async () => {
    const sentRecord = {
      ...ownerRecord,
      status: "draft" as const,
      internalApproval: {
        approvedAt: "2026-10-22T00:00:00.000Z",
        approvedBy: { id: currentUser.id, email: currentUser.email, name: currentUser.name },
      },
    };
    const approvedRecord = {
      ...sentRecord,
      status: "approved" as const,
      customerApproval: null,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      if (target === "/api/quotations/2" && init?.method === "PATCH") {
        expect(JSON.parse(String(init.body))).toEqual({ status: "approved" });
        return Response.json({ record: approvedRecord }, { status: 200 });
      }
      return Response.json({ records: [sentRecord] }, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-OWNER");
    await user.selectOptions(screen.getByLabelText("S7-HISTORY-OWNER の状態"), "approved");

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/quotations/2",
      expect.objectContaining({ method: "PATCH" }),
    ));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/film-orders"));
  });

  it("opens the linked film quotation directly from URL parameters", async () => {
    window.history.replaceState({}, "", "/history?record=1&tab=film");
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? Response.json({ error: "pdf_not_found" }, { status: 404 })
        : Response.json({ records: [adminRecord] }, { status: 200 })
    )));

    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText(/異形パウチ専用フィルム/);
    expect(screen.getByText("K-HISTORY-ADMIN-F")).toBeInTheDocument();
    expect(screen.getAllByText("S7-HISTORY-ADMIN").length).toBeGreaterThan(0);
    expect(screen.getByTestId("film-quote-tab")).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("article", { name: "フィルム見積書A4" })).toBeVisible();

    window.history.replaceState({}, "", "/history");
    vi.unstubAllGlobals();
  });

  it("regenerates a stored film quotation whose unit price excludes shipping and customs", async () => {
    const inconsistentRecord: QuotationRecord = {
      ...adminRecord,
      payload: {
        calculationChecklistSnapshot: {
          printingMethod: "digital",
          film: {
            requiredLengthM: "1194.4444444444445",
            orderLengthM: "1200",
            unitPrice: "252",
            filmTotal: "363000",
          },
          materialWidthMm: "556",
          skus: [{ name: "History Pouch", quantity: "10000", orderLengthM: "1200", colorCount: "4" }],
        },
        filmQuotation: {
          quotationNumber: "K-HISTORY-ADMIN-F",
          pouchQuotationNumber: adminRecord.quotationNumber,
          endCustomerName: "History Test",
          productName: "History Pouch",
          filmComposition: "PET12+AL7+PET12+LLDPE50μ",
          printingMethodLabel: "デジタル印刷",
          colorCountLabel: "4色",
          quantity: "10000",
          issueDate: adminRecord.issueDate,
          validUntil: adminRecord.validUntil,
          items: [{
            description: "異形パウチ専用フィルム",
            specification: "",
            webWidthMm: "556",
            orderLengthM: "1200",
            unitPriceYenPerM: "252",
            amountYen: "363000",
          }],
          subtotal: "363000",
          tax: "36300",
          grandTotal: "399300",
          notes: [],
        },
      } as never,
    };
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? Response.json({ error: "pdf_not_found" }, { status: 404 })
        : Response.json({ records: [inconsistentRecord] }, { status: 200 })
    )));
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    await user.click(screen.getByTestId("film-quote-tab"));

    expect(screen.getByText(/302\.5/)).toBeInTheDocument();
    expect(screen.getByText(/単価条件：フィルム製作・国内輸送・海外輸送・通関費込み/)).toBeInTheDocument();
  });

  it("displays, downloads, and prints only the canonical stored quotation PDF", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x67, 0x30, 0x30, 0x34]);
    const pdfBlob = new Blob([pdfBytes], { type: "application/pdf" });
    const objectsByBlobUrl = new Map<string, Blob>();
    const createObjectUrl = vi.fn((blob: Blob) => {
      const url = `blob:stored-pdf-${objectsByBlobUrl.size + 1}`;
      objectsByBlobUrl.set(url, blob);
      return url;
    });
    const revokeObjectUrl = vi.fn();
    const MockURL = class extends URL {};
    (MockURL as typeof URL).createObjectURL = createObjectUrl;
    (MockURL as typeof URL).revokeObjectURL = revokeObjectUrl;
    vi.stubGlobal("URL", MockURL);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).endsWith("/pdf")
        ? {
          ok: true,
          status: 200,
          headers: new Headers({
            "Content-Type": "application/pdf",
            "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent("S7-HISTORY-ADMIN.pdf")}`,
          }),
          blob: async () => pdfBlob,
        } as Response
        : Response.json({ records: [adminRecord] }, { status: 200 })
    ));
    vi.stubGlobal("fetch", fetchMock);
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const openedWindow = { opener: window } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(openedWindow);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    expect(screen.queryByTestId("stored-quotation-pdf")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/quotations/1/pdf", { cache: "default" });
    await user.click(screen.getByTestId("detail-download-current"));
    const iframe = await screen.findByTestId("stored-quotation-pdf");
    const displayUrl = iframe.getAttribute("src") ?? "";
    expect(displayUrl).toMatch(/^blob:stored-pdf-1$/);
    expect(objectsByBlobUrl.get(displayUrl)).toBe(pdfBlob);
    expect(fetchMock).toHaveBeenCalledWith("/api/quotations/1/pdf", { cache: "default" });
    expect(screen.queryByRole("article", { name: "見積書A4" })).not.toBeInTheDocument();

    await user.click(screen.getByTestId("detail-download-current"));
    await waitFor(() => expect(
      fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/pdf")),
    ).toHaveLength(1));
    const downloadUrl = createObjectUrl.mock.results[0]?.value ?? "";
    expect(objectsByBlobUrl.get(downloadUrl)).toBe(pdfBlob);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/pdf"))).toHaveLength(1);

    await user.click(screen.getByTestId("detail-print-current"));
    expect(openSpy).toHaveBeenCalledWith(displayUrl, "_blank");
    expect(openedWindow.opener).toBeNull();
    expect(printSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("article", { name: "見積書A4" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("stored-quotation-pdf-error")).not.toBeInTheDocument();

    cleanup();
    printSpy.mockRestore();
    openSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("reports a blocked popup only when the canonical PDF viewer really is null", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const pdfBlob = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: "application/pdf" });
    const MockURL = class extends URL {};
    (MockURL as typeof URL).createObjectURL = vi.fn(() => "blob:blocked-pdf");
    (MockURL as typeof URL).revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", MockURL);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? {
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/pdf" }),
          blob: async () => pdfBlob,
        } as Response
        : Response.json({ records: [adminRecord] }, { status: 200 })
    )));
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    await user.click(screen.getByTestId("detail-print-current"));
    await screen.findByTestId("stored-quotation-pdf");
    await user.click(screen.getByTestId("detail-print-current"));
    await waitFor(() => expect(screen.getByTestId("stored-quotation-pdf-error")).toHaveTextContent(
      "ポップアップがブロックされました。PDFをダウンロードして印刷してください。",
    ));
    expect(openSpy).toHaveBeenCalledWith("blob:blocked-pdf", "_blank");

    cleanup();
    openSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("shows a missing-PDF error and never renders or prints the divergent A4 fallback", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const MockURL = class extends URL {};
    (MockURL as typeof URL).createObjectURL = vi.fn(() => `blob:stored-pdf-${Math.random()}`);
    (MockURL as typeof URL).revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", MockURL);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith("/pdf")
        ? Response.json({ error: "pdf_not_found" }, { status: 404 })
        : Response.json({ records: [adminRecord] }, { status: 200 })
    )));
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const user = userEvent.setup();
    render(<HistoryClient currentUser={currentUser} />);

    await screen.findByText("S7-HISTORY-ADMIN");
    await user.click(screen.getAllByRole("button", { name: "詳細" })[0]);
    expect(screen.getByTestId("stored-quotation-pdf-error")).toHaveTextContent(
      "PDFは未取得です。ダウンロード・印刷ボタンを押したときに読み込みます。",
    );
    await user.click(screen.getByTestId("detail-download-current"));
    expect(await screen.findByTestId("stored-quotation-pdf-error")).toHaveTextContent(
      "見積書PDFが見つかりません。",
    );
    expect(screen.queryByTestId("stored-quotation-pdf")).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "見積書A4" })).not.toBeInTheDocument();
    expect(screen.getByTestId("detail-download-current")).toBeEnabled();
    expect(screen.getByTestId("detail-print-current")).toBeEnabled();

    printSpy.mockRestore();
    openSpy.mockRestore();
    vi.unstubAllGlobals();
  });
});
