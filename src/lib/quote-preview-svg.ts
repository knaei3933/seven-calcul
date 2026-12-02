export function serializeQuotationPreviewToHtmlDocument(
  preview: HTMLElement,
  fitScale: number,
): string {
  const clone = preview.cloneNode(true) as HTMLElement;
  clone.style.setProperty("--quote-a4-fit-scale", String(fitScale));
  clone.style.margin = "0";
  clone.style.boxShadow = "none";
  clone.querySelectorAll(".sheet-editable").forEach((node) => {
    (node as HTMLElement).style.background = "transparent";
    (node as HTMLElement).style.borderBottomColor = "transparent";
    (node as HTMLElement).style.boxShadow = "none";
  });

  let css = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      css += `${Array.from(sheet.cssRules).map((rule) => rule.cssText).join("\n")}\n`;
    } catch {
      // Cross-origin sheets cannot be serialized, but application quotation
      // styles are same-origin.
    }
  }
  css = css.replace(/url\((['"]?)(?!['"]?data:)([^)'"]+)\1\)/g, (_match, quote, url) => (
    `url(${quote}${new URL(url, document.baseURI).href}${quote})`
  ));

  // Next Font はCSS layer化や遅延登録の関係でCSSOM経由では必ずしも
  // @font-faceとして取れない。実際に読み込んだフォントURLから明示的に再登録する。
  const fontFaces = performance.getEntriesByType("resource")
    .map((entry) => entry.name)
    .filter((url) => /Noto(?:Sans|Serif)JP[^"')]+\.ttf$/i.test(url))
    .map((url) => {
      const family = /NotoSerifJP/i.test(url) ? "notoSerifJP" : "notoSansJP";
      return `@font-face { font-family: "${family}"; src: url("${url}") format("truetype"); }`;
    })
    .join("\n");
  css = `${fontFaces}\n${css}`;

  clone.querySelectorAll("img").forEach((image) => {
    image.src = new URL(image.getAttribute("src") ?? "", document.baseURI).href;
  });

  const contentSecurityPolicy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${new URL(document.baseURI).origin} data:`,
    `font-src ${new URL(document.baseURI).origin} data:`,
    "script-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">
<style>
@page { size: 210mm 297mm; margin: 0; }
html, body { margin: 0; padding: 0; background: white; }
</style>
<style>${css}</style>
</head>
<body>${clone.outerHTML}</body>
</html>`;
}
