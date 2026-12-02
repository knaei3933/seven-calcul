import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getSessionUser = vi.fn();
const newPage = vi.fn();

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
    getSessionUser.mockResolvedValue({ id: 1, email: "user@example.test" });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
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
      evaluate: vi.fn(async (_operation: unknown, budget?: number) => {
        if (budget === 1123) {
          return { ratio: 2, measured: 2_246, hasSheet: true, hasFit: true };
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
    const body = { html, fitScale: 0.8 };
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
});
