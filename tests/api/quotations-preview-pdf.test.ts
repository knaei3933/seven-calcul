import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getSessionUser = vi.fn();
const newPage = vi.fn();
const fontCacheDirectory = `/tmp/pouch-preview-pdf-test-${process.pid}`;

vi.mock("@/lib/api-auth", () => ({
  getSessionUser: (request: Request) => getSessionUser(request),
}));
vi.mock("playwright-core", () => ({
  chromium: {
    launch: vi.fn(async () => ({
      newPage,
      close: vi.fn(async () => {}),
    })),
  },
}));
vi.mock("@sparticuz/chromium", () => ({
  default: {
    args: ["--headless"],
    executablePath: vi.fn(async () => "/tmp/mock-chromium"),
  },
}));

const { POST } = await import("@/app/api/quotations/preview-pdf/route");

function createRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:3000/api/quotations/preview-pdf", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("quotation preview PDF API", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PUBLIC_ORIGIN = "http://127.0.0.1:3000";
    (process.env as { NODE_ENV?: string }).NODE_ENV = "test";
    process.env.PREVIEW_FONT_CACHE_DIR = fontCacheDirectory;
    getSessionUser.mockResolvedValue({ id: 1, email: "user@example.test" });
    newPage.mockImplementation(async () => ({
      route: vi.fn(async () => {}),
      setContent: vi.fn(async () => {}),
      emulateMedia: vi.fn(async () => {}),
      evaluate: vi.fn(async (_operation: unknown, budget?: { budgetHeightPx?: number; budgetWidthPx?: number }) => ({
        ratio: 2, measuredHeight: (budget?.budgetHeightPx ?? 1) * 2, measuredWidth: (budget?.budgetWidthPx ?? 1), hasSheet: true, hasFit: true, bottomOverflow: true, rightOverflow: false,
      })),
      pdf: vi.fn(async () => {
        throw new Error("first request stopped");
      }),
      close: vi.fn(async () => {}),
    }));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    rmSync(fontCacheDirectory, { recursive: true, force: true });
  });

  it("rejects unauthenticated requests before validating HTML", async () => {
    getSessionUser.mockResolvedValue(null);
    const response = await POST(createRequest({ html: "<html></html>", fitScale: 1 }));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "authentication_required" });
  });

  it("rejects origins that do not match deployment configuration", async () => {
    const response = await POST(createRequest({
      html: '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body><article id="quote-preview"></article></body></html>',
      fitScale: 1,
    }, { origin: "http://169.254.169.254", "content-length": "141" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_preview_origin" });
  });

  it("accepts additional configured origin aliases", async () => {
    delete process.env.PUBLIC_ORIGIN;
    process.env.PREVIEW_PDF_ALLOWED_ORIGINS = " https://quote.example.test , https://preview.example.test ";
    const response = await POST(createRequest({
      html: '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body></body></html>',
      fitScale: 1,
    }, { origin: "https://preview.example.test", "content-length": "137" }));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ error: "quotation_pdf_overflow" });
  });

  it("rejects chunked bodies without a content length", async () => {
    const request = createRequest({ html: "<html></html>" }, { origin: "http://127.0.0.1:3000" });
    request.headers.delete("content-length");
    const response = await POST(request);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_preview_size" });
  });

  it("limits concurrent browser work with a readable response", async () => {
    const html = '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body></body></html>';
    const body = JSON.stringify({ html, fitScale: 1 });
    const releaseFirstPageRef: Array<() => void> = [];
    newPage.mockImplementation(async () => ({
      route: vi.fn(async () => {}),
      setContent: vi.fn(() => new Promise<void>((resolve) => {
        releaseFirstPageRef.push(() => resolve());
      })),
      emulateMedia: vi.fn(async () => {}),
      evaluate: vi.fn(async () => ({ ratio: 1, measuredHeight: 1123, measuredWidth: 794, hasSheet: true, hasFit: true, bottomOverflow: false, rightOverflow: false })),
      pdf: vi.fn(async () => {
        throw new Error("first request stopped");
      }),
      close: vi.fn(async () => {}),
    }));
    const first = POST(createRequest({ html, fitScale: 1 }, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(body.length),
    }));
    await vi.waitFor(() => expect(releaseFirstPageRef).toHaveLength(1));
    const second = await POST(createRequest({ html, fitScale: 1 }, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(body.length),
    }));
    expect(second.status).toBe(429);
    await expect(second.json()).resolves.toMatchObject({ error: "preview_pdf_busy" });
    const third = await POST(createRequest({ html, fitScale: 1 }, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(body.length),
    }));
    expect(third.status).toBe(429);
    await expect(third.json()).resolves.toMatchObject({ error: "preview_pdf_busy" });
    expect(newPage).toHaveBeenCalledTimes(1);
    releaseFirstPageRef[0]?.();
    const firstResponse = await first;
    expect(firstResponse.status).toBe(500);
    expect(newPage).toHaveBeenCalledTimes(1);
  });

  it("blocks a same-origin redirect before following its destination", async () => {
    const route = {
      request: () => ({
        method: () => "GET",
        url: () => "http://127.0.0.1:3000/media/font.ttf",
      }),
      fetch: vi.fn(async () => ({ status: () => 302 })),
      abort: vi.fn(async () => {}),
    };
    newPage.mockImplementation(async () => ({
      route: (pattern: unknown, handler: (routeArgument: typeof route) => Promise<void>) => handler(route),
      setContent: vi.fn(async () => {}),
      emulateMedia: vi.fn(async () => {}),
      evaluate: vi.fn(async () => {
        throw new Error("redirect test stopped");
      }),
      pdf: vi.fn(async () => Buffer.from("%PDF-1.4\n")),
      close: vi.fn(async () => {}),
    }));
    const html = '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body><div class="a4-sheet"><div class="quote-a4-fit"></div></div></body></html>';
    const body = { html, fitScale: 1 };
    await POST(createRequest(body, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(JSON.stringify(body).length),
    }));
    expect(route.fetch).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0 }));
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
  });

  it("aborts immediately when fetching an allowed asset fails", async () => {
    const route = {
      request: () => ({
        method: () => "GET",
        url: () => "http://127.0.0.1:3000/media/font.ttf",
      }),
      fetch: vi.fn(async () => {
        throw new Error("asset fetch failed");
      }),
      abort: vi.fn(async () => {}),
    };
    const setContent = vi.fn(async () => {});
    newPage.mockImplementation(async () => ({
      route: (pattern: unknown, handler: (routeArgument: typeof route) => Promise<void>) => handler(route),
      setContent,
      emulateMedia: vi.fn(async () => {}),
      evaluate: vi.fn(async () => ({ ratio: 1, measuredHeight: 1123, measuredWidth: 794, hasSheet: true, hasFit: true, bottomOverflow: false, rightOverflow: false })),
      pdf: vi.fn(async () => Buffer.from("%PDF-1.4\n")),
      close: vi.fn(async () => {}),
    }));
    const html = '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body><div class="a4-sheet"><div class="quote-a4-fit"></div></div></body></html>';
    const body = { html, fitScale: 1 };
    const response = await POST(createRequest(body, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(JSON.stringify(body).length),
    }));
    expect(route.fetch).toHaveBeenCalledTimes(1);
    expect(route.abort).toHaveBeenCalledWith("connectionrefused");
    expect(response.status).toBe(500);
  });

  it("rejects executable HTML without launching a browser", async () => {
    const html = '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body><script>while(1){}</script></body></html>';
    const response = await POST(createRequest({ html, fitScale: 1 }, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(JSON.stringify({ html, fitScale: 1 }).length),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_preview_html" });
  });

  it("rejects oversized request bodies before reading them", async () => {
    const response = await POST(createRequest({ html: "<html></html>" }, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(6 * 1024 * 1024),
    }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_preview_size" });
  });

  it("returns a clear overflow error instead of silently clipping", async () => {
    newPage.mockImplementation(async () => ({
      route: vi.fn(),
      setContent: vi.fn(async () => {}),
      emulateMedia: vi.fn(async () => {}),
      addStyleTag: vi.fn(async () => {}),
      evaluate: vi.fn(async (_operation: unknown, budget?: { budgetHeightPx?: number; budgetWidthPx?: number }) => {
        if (budget?.budgetHeightPx === 1123) {
          return { ratio: 2, measuredHeight: 2_246, measuredWidth: 794, hasSheet: true, hasFit: true, bottomOverflow: true, rightOverflow: false };
        }
        return undefined;
      }),
      pdf: vi.fn(),
      close: vi.fn(async () => {}),
    }));
    const html = [
      '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"><style>',
      '@font-face { src: url("http://127.0.0.1:3000/media/NotoSansJP_Quotation_Regular-abc.ttf"); }',
      '@font-face { src: url("http://127.0.0.1:3000/media/NotoSansJP_Quotation_Bold-abc.ttf"); }',
      '</style></head><body><article id="quote-preview"><div class="a4-sheet"><div class="quote-a4-fit"></div></div></article></body></html>',
    ].join("");
    const body = { html, fitScale: 0.82 };
    const response = await POST(createRequest(body, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(JSON.stringify(body).length),
    }));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "quotation_pdf_overflow",
      message: expect.stringContaining("内容高さ 2246px"),
    });
    expect(newPage).toHaveBeenCalledWith(expect.objectContaining({ javaScriptEnabled: false }));
  });

  it("rejects price-box overlap instead of emitting clipped content", async () => {
    newPage.mockImplementation(async () => ({
      route: vi.fn(),
      setContent: vi.fn(async () => {}),
      emulateMedia: vi.fn(async () => {}),
      addStyleTag: vi.fn(async () => {}),
      evaluate: vi.fn(async () => ({
        ratio: 1.01,
        measuredHeight: 1000,
        measuredWidth: 794,
        hasSheet: true,
        hasFit: true,
        bottomOverflow: false,
        rightOverflow: false,
        priceBoxOverflow: true,
        sectionOverlap: true,
      })),
      pdf: vi.fn(),
      close: vi.fn(async () => {}),
    }));
    const html = '<html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src none"></head><body><article id="quote-preview"><div class="a4-sheet"><div class="quote-a4-fit"></div></div></article></body></html>';
    const body = { html, fitScale: 0.9 };
    const response = await POST(createRequest(body, {
      origin: "http://127.0.0.1:3000",
      "content-length": String(JSON.stringify(body).length),
    }));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "quotation_pdf_overflow",
      message: expect.stringContaining("価格ボックスと明細表の重なり"),
    });
  });
});
