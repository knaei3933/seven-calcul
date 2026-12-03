import path from "node:path";
import { copyFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/api-auth";
import { measureQuoteOverflowInPage } from "@/lib/quote-overflow";
import type { Browser } from "playwright-core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type PreviewPdfRequest = {
  html?: unknown;
  fitScale?: unknown;
};

class PreviewConfigurationError extends Error {}

class PreviewBusyError extends Error {}

const ALLOWED_FIT_SCALE_RANGE = { min: 0.82, max: 1 } as const;
const A4_HEIGHT_PX = 1123;
const A4_WIDTH_PX = 794;
const MAX_REQUEST_BYTES = 5_000_000;
const OVERFLOW_MESSAGE = "見積書の内容がA4 1ページに収まりません。SKU数・品名・説明文・備考を短くしてください。";
const PREVIEW_PAGE_TIMEOUT_MS = 10_000;
const PREVIEW_OPERATION_TIMEOUT_MS = 5_000;
const PREVIEW_TOTAL_TIMEOUT_MS = 25_000;
let activePreviewSlots = 0;

function normalizeConfiguredOrigin(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  const candidate = value.includes("://") ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (!/^https?:$/i.test(url.protocol) || url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function configuredPreviewOrigins(): string[] {
  const configured = [
    process.env.PUBLIC_ORIGIN,
    ...(process.env.PREVIEW_PDF_ALLOWED_ORIGINS ?? "").split(","),
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_URL,
  ]
    .map(normalizeConfiguredOrigin)
    .filter((origin): origin is string => Boolean(origin));
  const unique = [...new Set(configured)];
  if (unique.length > 0) return unique;
  // 開発環境のみPORTから固定値を作る。リクエストヘッダーは基準に使わない。
  if (process.env.NODE_ENV !== "production") {
    const port = process.env.PORT ?? "3000";
    return [`http://127.0.0.1:${port}`];
  }
  return [];
}

let previewFontsPromise: Promise<void> | null = null;

async function installPreviewFonts(): Promise<void> {
  const fontDirectory = path.join(process.cwd(), "src", "fonts");
  const targetDirectory = process.env.PREVIEW_FONT_CACHE_DIR
    ? path.join(process.env.PREVIEW_FONT_CACHE_DIR, "NotoSansJP")
    : path.join(tmpdir(), "fonts", "fonts", "NotoSansJP");
  await mkdir(targetDirectory, { recursive: true });
  const copies = [
    ["NotoSansJP-Quotation-Regular.ttf", "NotoSansJP-Regular.ttf"],
    ["NotoSansJP-Quotation-Bold.ttf", "NotoSansJP-Bold.ttf"],
  ] as const;
  for (const [sourceName, targetName] of copies) {
    try {
      await copyFile(
        path.join(/*turbopackIgnore: true*/ fontDirectory, sourceName),
        path.join(/*turbopackIgnore: true*/ targetDirectory, targetName),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
}

function installPreviewFontsOnce(): Promise<void> {
  previewFontsPromise ??= installPreviewFonts();
  return previewFontsPromise.catch((error: unknown) => {
    // 一時的な失敗でも壊れたキャッシュを以降の要求に使わせない。
    previewFontsPromise = null;
    throw error;
  });
}

function withTimeout<T>(operation: Promise<T>, label: string, timeoutMs: number, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  const budget = Math.min(timeoutMs, remaining);
  if (budget <= 0) return Promise.reject(new Error(`${label} timed out`));
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), budget);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function getBrowser(): Promise<Browser> {
  const [{ chromium }, serverlessChromium] = await Promise.all([
    import("playwright-core"),
    import("@sparticuz/chromium"),
  ]);
  const executablePath = await serverlessChromium.default.executablePath();
  // executablePathが@sparticuzのfontconfig一式を/tmp/fontsへ展開した後に追加する。
  await installPreviewFontsOnce();
  return chromium.launch({
    args: serverlessChromium.default.args,
    executablePath,
    headless: true,
    timeout: PREVIEW_PAGE_TIMEOUT_MS,
  });
}

async function acquirePreviewSlot(): Promise<void> {
  if (activePreviewSlots >= 1) {
    throw new PreviewBusyError("PDF作成中です。完了してから再度実行してください。");
  }
  activePreviewSlots += 1;
}

function releasePreviewSlot(): void {
  activePreviewSlots = Math.max(0, activePreviewSlots - 1);
}

export async function POST(request: Request): Promise<Response> {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });

  const origins = configuredPreviewOrigins();
  if (origins.length === 0) {
    return NextResponse.json({
      error: "preview_origin_not_configured",
      message: "PDF生成用の公開オリジン設定がありません。",
    }, { status: 500 });
  }

  const declaredOrigin = request.headers.get("origin");
  const declaredMatches = Boolean(declaredOrigin && origins.includes(declaredOrigin));
  if (!declaredMatches) return NextResponse.json({ error: "invalid_preview_origin" }, { status: 400 });

  const contentLength = Number(request.headers.get("content-length"));
  if (!Number.isInteger(contentLength) || contentLength <= 0 || contentLength > MAX_REQUEST_BYTES) {
    return NextResponse.json({
      error: "invalid_preview_size",
      message: `見積書HTMLが大きすぎます（上限${Math.floor(MAX_REQUEST_BYTES / 1024 / 1024)}MB）。`,
    }, { status: 413 });
  }

  let html = "";
  let requestedScale = 1;
  try {
    const payload = await request.json() as PreviewPdfRequest;
    html = typeof payload.html === "string" ? payload.html : "";
    requestedScale = typeof payload.fitScale === "number" && Number.isFinite(payload.fitScale)
      ? payload.fitScale
      : 1;
  } catch {
    return NextResponse.json({ error: "invalid_preview_html" }, { status: 400 });
  }
  if (html.length === 0 || html.length > MAX_REQUEST_BYTES) {
    return NextResponse.json({
      error: "invalid_preview_size",
      message: `見積書HTMLが大きすぎます（上限${Math.floor(MAX_REQUEST_BYTES / 1024 / 1024)}MB）。`,
    }, { status: 413 });
  }
  if (requestedScale < ALLOWED_FIT_SCALE_RANGE.min || requestedScale > ALLOWED_FIT_SCALE_RANGE.max) {
    return NextResponse.json({ error: "quotation_pdf_overflow", message: OVERFLOW_MESSAGE }, { status: 422 });
  }
  const documentHead = html.slice(0, 2_000);
  const executablePattern = /<\s*(?:script|iframe|frame|object|embed|link|base)\b|javascript:/i;
  if (!documentHead.includes('http-equiv="Content-Security-Policy"') || executablePattern.test(html)) {
    return NextResponse.json({ error: "invalid_preview_html" }, { status: 400 });
  }

  let browser: Browser | null = null;
  let page = null;
  let ownsPreviewSlot = false;
  const deadline = Date.now() + PREVIEW_TOTAL_TIMEOUT_MS;
  try {
    await acquirePreviewSlot();
    ownsPreviewSlot = true;
    browser = await getBrowser();
    // ユーザーHTMLではJavaScriptを実行させない。描画に必要なレイアウト操作はCDP経由で行う。
    page = await browser.newPage({
      viewport: { width: 1_100, height: A4_HEIGHT_PX },
      javaScriptEnabled: false,
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const sameOrigin = origins.includes(url.origin) && /^https?:$/i.test(url.protocol);
      const allowedAsset = /^\/_next\/static\//.test(url.pathname)
        || /\.(?:png|jpe?g|webp|svg|ttf|woff2?)$/i.test(url.pathname);
      if (!sameOrigin || request.method() !== "GET" || !allowedAsset) {
        await route.abort("blockedbyclient");
        return;
      }
      // route.continueは30xの行き先を検査できない。自前fetchで1段目だけ受け、
      // リダイレクト応答はその時点で遮断する。
      let response;
      try {
        response = await route.fetch({ maxRedirects: 0, timeout: PREVIEW_OPERATION_TIMEOUT_MS });
      } catch {
        await route.abort("connectionrefused");
        return;
      }
      if (response.status() >= 300 && response.status() < 400) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.fulfill({ response });
    });
    await withTimeout(page.emulateMedia({ media: "print" }), "emulateMedia", PREVIEW_OPERATION_TIMEOUT_MS, deadline);
    // headless Chromium 152ではzoomのレイアウト再計算が安定しないため、
    // PDFでも同一原点のtransformで縮小し、幅/高さを補正してA4内に配置する。
    // javaScriptEnabled:falseではaddStyleTagがCDP評価で滞るため、HTMLへ直接埋めこむ。
    const printOverrideCss = `
      .quote-a4-fit {
        zoom: 1 !important;
        overflow: visible !important;
        transform: scale(var(--quote-a4-fit-scale, 1)) !important;
        transform-origin: top left !important;
        width: calc(100% / var(--quote-a4-fit-scale, 1)) !important;
        height: auto !important;
        min-height: 0 !important;
      }
      body { font-family: "Noto Sans JP", "NotoSansJP", sans-serif !important; }
      .a4-sheet { font-family: "Noto Sans JP", "NotoSansJP", sans-serif !important; font-variant-numeric: tabular-nums !important; }
      .terms .notes .sheet-editable { white-space: normal !important; }
      @media print {
        .price-highlight { grid-template-columns: 1.15fr 1.15fr .85fr .85fr !important; }
      }
    `;
    if (!html.includes("</head>")) {
      throw new PreviewConfigurationError("見積書HTMLにhead要素がありません。");
    }
    const renderedHtml = html.replace("</head>", `<style>${printOverrideCss}</style></head>`);
    await withTimeout(
      page.setContent(renderedHtml, { waitUntil: "load", timeout: PREVIEW_PAGE_TIMEOUT_MS }),
      "setContent",
      PREVIEW_PAGE_TIMEOUT_MS,
      deadline,
    );
    let fitScale = requestedScale;
    let overflow: ReturnType<typeof measureQuoteOverflowInPage> = {
      ratio: Number.POSITIVE_INFINITY,
      measuredHeight: 0,
      measuredWidth: 0,
      hasSheet: false,
      hasFit: false,
      bottomOverflow: false,
      rightOverflow: false,
      priceBoxOverflow: false,
      sectionOverlap: false,
    };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await withTimeout(page.evaluate((scale) => {
        document.querySelector<HTMLElement>(".quote-a4-fit")
          ?.style.setProperty("--quote-a4-fit-scale", String(scale));
      }, fitScale), "set fit scale", PREVIEW_OPERATION_TIMEOUT_MS, deadline);
      overflow = await withTimeout(page.evaluate(measureQuoteOverflowInPage, { budgetHeightPx: A4_HEIGHT_PX, budgetWidthPx: A4_WIDTH_PX }), "measure A4 fit", PREVIEW_OPERATION_TIMEOUT_MS, deadline);
      if (overflow.ratio <= 1) break;
      const nextScale = fitScale * (1 / Math.min(overflow.ratio, 1.12)) * 0.985;
      if (nextScale < ALLOWED_FIT_SCALE_RANGE.min) break;
      fitScale = nextScale;
    }
    if (!overflow.hasSheet || !overflow.hasFit || overflow.ratio > 1) {
      return NextResponse.json({
        error: "quotation_pdf_overflow",
        message: overflow.priceBoxOverflow || overflow.sectionOverlap
          ? `${OVERFLOW_MESSAGE}（価格ボックス=${overflow.priceBoxOverflow ? "検知" : "なし"}／明細表=${overflow.sectionOverlap ? "検知" : "なし"}）`
          : overflow.rightOverflow
          ? `${OVERFLOW_MESSAGE}（内容幅 ${Math.ceil(overflow.measuredWidth)}px / A4幅 ${A4_WIDTH_PX}px）`
          : `${OVERFLOW_MESSAGE}（内容高さ ${Math.ceil(overflow.measuredHeight)}px / A4 ${A4_HEIGHT_PX}px）`,
      }, { status: 422 });
    }

    const pdfBytes = await withTimeout(page.pdf({
      width: "210mm",
      height: "297mm",
      printBackground: true,
      preferCSSPageSize: false,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
    }), "page.pdf", PREVIEW_PAGE_TIMEOUT_MS, deadline);
    const { PDFDocument } = await import("pdf-lib");
    const pdf = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    if (pdf.getPageCount() !== 1) {
      return NextResponse.json({
        error: "quotation_pdf_overflow",
        message: `${OVERFLOW_MESSAGE}（PDF ${pdf.getPageCount()}ページ）`,
      }, { status: 422 });
    }
    return new Response(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent("お見積書.pdf"),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof PreviewBusyError) {
      return NextResponse.json({ error: "preview_pdf_busy", message: error.message }, { status: 429 });
    }
    if (error instanceof PreviewConfigurationError) {
      return NextResponse.json({ error: "invalid_preview_html", message: error.message }, { status: 400 });
    }
    console.error("[preview-pdf] generation failed", error);
    return NextResponse.json({ error: "preview_pdf_failed" }, { status: 500 });
  } finally {
    if (ownsPreviewSlot) releasePreviewSlot();
    await page?.close().catch(() => {});
    if (browser) {
      try {
        await Promise.race([
          browser.close(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("browser.close timed out")), 3_000)),
        ]);
      } catch {
        // closeが失敗してもserverless環境に残らないようにプロセスを強制終了する。
        try {
          const launchedBrowser = browser as Browser & {
            process?: () => { kill: (signal: string) => void } | null;
          };
          const childProcess = launchedBrowser.process?.();
          childProcess?.kill("SIGKILL");
        } catch {
          // 既に終了している場合は不要。
        }
      }
    }
  }
}
