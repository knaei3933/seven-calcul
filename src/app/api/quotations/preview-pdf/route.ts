import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/api-auth";
import type { Browser } from "playwright-core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

async function getBrowser(): Promise<Browser> {
  const [{ chromium }, serverlessChromium] = await Promise.all([
    import("playwright-core"),
    import("@sparticuz/chromium"),
  ]);
  const executablePath = await serverlessChromium.default.executablePath();
  return chromium.launch({
    args: serverlessChromium.default.args,
    executablePath,
    headless: true,
  });
}

type PreviewPdfRequest = {
  html?: unknown;
  fitScale?: unknown;
};

const ALLOWED_FIT_SCALE_RANGE = { min: 0.65, max: 1 } as const;
const A4_HEIGHT_PX = 1123;

async function inlineTrustedNotoFont(html: string, trustedOrigin: string): Promise<string> {
  const pattern = /url\(("|')?(https?:\/\/[^)"']+\/media\/NotoSansJP[^)"']+\.ttf)\1\)/gi;
  const urls = [...new Set(Array.from(html.matchAll(pattern), (match) => match[2]))];
  let embedded = html;
  for (const value of urls) {
    const fontUrl = new URL(value);
    if (fontUrl.origin !== trustedOrigin || !/^\/media\/NotoSansJP[^/]*\.ttf$/i.test(fontUrl.pathname)) continue;
    const response = await fetch(fontUrl);
    if (!response.ok) continue;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) continue;
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    embedded = embedded.replace(value, `data:font/ttf;base64,${btoa(binary)}`);
  }
  return embedded;
}

export async function POST(request: Request): Promise<Response> {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });

  const declaredOrigin = request.headers.get("origin");
  if (!declaredOrigin) return NextResponse.json({ error: "invalid_preview_origin" }, { status: 400 });
  let trustedOrigin: string;
  try {
    const declared = new URL(declaredOrigin);
    const host = request.headers.get("host");
    if (host && declared.host !== host) {
      return NextResponse.json({ error: "invalid_preview_origin" }, { status: 400 });
    }
    trustedOrigin = declared.origin;
  } catch {
    return NextResponse.json({ error: "invalid_preview_origin" }, { status: 400 });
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
  if (html.length === 0 || html.length > 5_000_000) {
    return NextResponse.json({ error: "invalid_preview_html" }, { status: 400 });
  }
  if (requestedScale < ALLOWED_FIT_SCALE_RANGE.min || requestedScale > ALLOWED_FIT_SCALE_RANGE.max) {
    return NextResponse.json({ error: "invalid_preview_scale" }, { status: 400 });
  }
  const documentHead = html.slice(0, 2_000);
  const executablePattern = /<\s*(?:script|iframe|frame|object|embed|link|base)\b|javascript:/i;
  if (!documentHead.includes('http-equiv="Content-Security-Policy"') || executablePattern.test(html)) {
    return NextResponse.json({ error: "invalid_preview_html" }, { status: 400 });
  }

  // クライアント直列化は完全文書として CSP を先頭に置く。ここでwrapperに埋め直すと
  // ChromiumのHTML parserがhead/styleを壊し、Next Fontが適用されないため直接渡す。
  const safeHtml = html;
  const embeddedHtml = await inlineTrustedNotoFont(safeHtml, trustedOrigin);
  let browser: Browser | null = null;
  let page = null;
  try {
    browser = await getBrowser();
    // 794pxのviewportだとmax-width:900pxのモバイル2列CSSが有効化されるため、
    // A4用紙へ出力する前のレイアウト判定はデスクトップ幅で行う。
    page = await browser.newPage({ viewport: { width: 1_100, height: A4_HEIGHT_PX } });
    // ユーザー入力を含む HTML を描くため、同一オリジンの静的なフォント/画像素材以外は読み込まない。
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const allowedAsset = /^\/_next\/static\//.test(url.pathname) || /\.(?:png|jpe?g|webp|svg|woff2?)$/i.test(url.pathname);
      if (url.origin === trustedOrigin && route.request().method() === "GET" && allowedAsset) {
        return void route.fetch().then((response) => route.fulfill({ response })).catch(() => route.abort());
      }
      return void route.abort();
    });
    await page.setContent(embeddedHtml, { waitUntil: "load", timeout: 10_000 });
    await page.emulateMedia({ media: "print" });
    // headless Chromium 152ではzoomのレイアウト再計算が安定しないため、
    // PDFでも同一原点のtransformで縮小し、幅/高さを補正してA4内に配置する。
    await page.addStyleTag({ content: `
      .quote-a4-fit {
        zoom: 1 !important;
        overflow: visible !important;
        transform: scale(var(--quote-a4-fit-scale, 1)) !important;
        transform-origin: top left !important;
        width: calc(100% / var(--quote-a4-fit-scale, 1)) !important;
        height: auto !important;
        min-height: 0 !important;
      }
      body { font-family: "notoSansJP", "Noto Sans JP", sans-serif !important; }
      .a4-sheet { font-family: "notoSansJP", "Noto Sans JP", sans-serif !important; font-variant-numeric: tabular-nums !important; }
      @media print {
        .price-highlight { grid-template-columns: repeat(4, minmax(0, 1fr)) !important; }
      }
    ` });
    await page.evaluate(() => document.fonts.ready);

    let fitScale = requestedScale;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await page.evaluate((scale) => {
        document.querySelector<HTMLElement>(".quote-a4-fit")
          ?.style.setProperty("--quote-a4-fit-scale", String(scale));
      }, fitScale);
      const overflowRatio = await page.evaluate((budget) => {
        const fit = document.querySelector<HTMLElement>(".quote-a4-fit");
        const sheet = document.querySelector<HTMLElement>(".a4-sheet");
        const measured = fit?.getBoundingClientRect().height ?? 0;
        const sheetHeight = sheet?.getBoundingClientRect().height ?? 0;
        return Math.max(measured / budget, sheetHeight / (budget + 4));
      }, A4_HEIGHT_PX);
      if (overflowRatio <= 1) break;
      const nextScale = fitScale * (1 / Math.min(overflowRatio, 1.12)) * 0.985;
      if (nextScale < ALLOWED_FIT_SCALE_RANGE.min) {
        return NextResponse.json({
          error: "quotation_pdf_overflow",
          message: "見積書の内容がA4 1ページに収まりません。SKU数や説明文を見直してください。",
        }, { status: 422 });
      }
      fitScale = nextScale;
    }

    const pdfBytes = await page.pdf({
      width: "210mm",
      height: "297mm",
      printBackground: true,
      preferCSSPageSize: false,
      margin: { top: "0", right: "0", bottom: "0", left: "0" },
    });
    return new Response(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent("お見積書.pdf"),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[preview-pdf] generation failed", error);
    return NextResponse.json({ error: "preview_pdf_failed" }, { status: 500 });
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
