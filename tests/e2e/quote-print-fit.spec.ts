import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { QUOTATION_DRAFT_KEY } from "../../src/lib/quotation-draft";

const longText = "LongProductName検証".repeat(6);

test.describe("quote PDF single-page fit", () => {
  test("default quotation prints on one A4 page", async ({ page }) => {
    await page.goto("/quote");
    await expect(page.locator("#quote-preview")).toBeVisible();
    const layout = await page.evaluate(() => {
      const isHorizontallyWhole = (node: Element) => node.scrollWidth <= node.clientWidth + 0.5;
      const cards = Array.from(document.querySelectorAll<HTMLElement>(".price-card"));
      const valueRows = Array.from(document.querySelectorAll<HTMLElement>(".price-value-row"));
      const valueRowGroups = new Map<number, number[]>();
      for (const row of valueRows) {
        const top = Math.round(row.getBoundingClientRect().top / 4) * 4;
        valueRowGroups.set(top, [...(valueRowGroups.get(top) ?? []), row.getBoundingClientRect().bottom]);
      }
      const cardChildren = cards.flatMap((card) => Array.from(card.querySelectorAll("*")).map((node) => ({
        label: node.className || node.tagName,
        overflowBottom: node.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom,
        overflowRight: node.getBoundingClientRect().right - card.getBoundingClientRect().right,
      })));
      return {
        specLabelsWhole: Array.from(document.querySelectorAll<HTMLElement>(".quote-spec dt")).every(isHorizontallyWhole),
        priceLabelsWhole: Array.from(document.querySelectorAll<HTMLElement>(".price-label, .price-condition")).every(isHorizontallyWhole),
        cardHeights: cards.map((card) => Number(card.getBoundingClientRect().height.toFixed(2))),
        valueBottomSpreads: Array.from(valueRowGroups.values()).map((bottoms) => Math.max(...bottoms) - Math.min(...bottoms)),
        priceChildrenOutside: cardChildren.filter((entry) => entry.overflowBottom > 2 || entry.overflowRight > 2),
      };
    });
    expect(layout.specLabelsWhole).toBe(true);
    expect(layout.priceLabelsWhole).toBe(true);
    expect(layout.priceChildrenOutside).toEqual([]);
    expect(new Set(layout.cardHeights).size).toBe(1);
    expect(layout.valueBottomSpreads.every((spread) => spread <= 1.5)).toBe(true);
    const pdf = await page.pdf({ format: "A4", printBackground: true });
    const pages = countPdfPages(pdf);
    console.log("[default] pdf pages:", pages);
    expect(pages).toBe(1);
  });

  test("long quotation content still prints on one A4 page", async ({ page }) => {
    const draft = JSON.stringify({
      productSummary: longText,
      sizeSummary: `60×80mm / 2連 / ${longText}`,
      quantity: "50000",
      targetMargin: "0.3",
      fillingCostPerPiece: "4",
      filmCostPerPiece: "1",
      filmMeterPrice: "200",
      filmOrderLengthM: "3500",
      totalCostPerPiece: "10",
      calculationVersion: "verify",
      resultHash: "hash",
      calculationFilmTotal: "1000000",
      customerName: "非常に長い顧客名株式会社検証用",
      customerAddress: `東京都千代田区非常に長い住所検証 ${longText}`,
    });
    await page.addInitScript(([key, value]) => {
      window.sessionStorage.setItem(key!, value!);
    }, [QUOTATION_DRAFT_KEY, draft]);
    await page.goto("/quote");
    await expect(page.locator("#quote-preview")).toBeVisible();

    // A4 시트의 비고(contentEditable)를 길게 채워 최악 상황을 만든다.
    await page.locator('[aria-label="備考"]').fill(`備考検証。`.repeat(40));

    // 인쇄 CSS가 적용되지 않은 화면 상태에서 beforeprint가 불려도
    // (Firefox/Safari 등의 타이밍) 올바른 축소율이 계산되어야 한다.
    const screenDispatchedScale = await page.evaluate(() => {
      window.dispatchEvent(new Event("beforeprint"));
      const fit = document.querySelector<HTMLElement>(".quote-a4-fit");
      return Number(fit?.style.getPropertyValue("--quote-a4-fit-scale") ?? "1");
    });
    console.log("[long] screen-dispatched scale:", screenDispatchedScale);
    expect(screenDispatchedScale).toBeGreaterThan(0);
    expect(screenDispatchedScale).toBeLessThan(1);

    const pdf = await page.pdf({ format: "A4", printBackground: true });
    const pages = countPdfPages(pdf);
    console.log("[long] pdf pages:", pages);
    expect(pages).toBe(1);

    // 인쇄 미디어에서 beforeprint 핸들러가 실제로 내용을 시트 안에 맞추는지 확인한다.
    await page.emulateMedia({ media: "print" });
    const printFit = await page.evaluate(() => {
      window.dispatchEvent(new Event("beforeprint"));
      const fit = document.querySelector<HTMLElement>(".quote-a4-fit");
      const sheet = document.querySelector<HTMLElement>(".a4-sheet");
      const footer = document.querySelector<HTMLElement>(".sheet-footer");
      if (!fit || !sheet || !footer) return null;
      return {
        scale: fit.style.getPropertyValue("--quote-a4-fit-scale"),
        footerBottom: footer.getBoundingClientRect().bottom,
        sheetBottom: sheet.getBoundingClientRect().bottom,
      };
    });
    console.log("[long] print fit:", JSON.stringify(printFit));
    expect(printFit).not.toBeNull();
    expect(printFit!.footerBottom).toBeLessThanOrEqual(printFit!.sheetBottom + 0.5);
    await page.emulateMedia({ media: null });
  });

  test("備考 is one box with one item per line and many lines still print on one A4 page", async ({ page }) => {
    await page.goto("/quote");
    await expect(page.getByTestId("quote-notes")).toBeVisible();
    const readNotes = () => page.evaluate(() => {
      const box = document.querySelector<HTMLElement>("#quote-preview .terms");
      const body = document.querySelector<HTMLElement>("#quote-preview [aria-label='備考']");
      if (!box || !body) return null;
      const style = getComputedStyle(body);
      // 各行の左端：段組みなら行ごとに x が大きくずれる。
      const range = document.createRange();
      range.selectNodeContents(body);
      // 行末の幅 0 の箱は除き、文字のある行の箱だけで比べる。
      const lefts = Array.from(range.getClientRects()).filter((rect) => rect.width > 2).map((rect) => Math.round(rect.left));
      return {
        boxes: document.querySelectorAll("#quote-preview .terms").length,
        columnCount: style.columnCount,
        display: style.display,
        fontSizePt: Number.parseFloat(style.fontSize) * 0.75,
        lines: (body.innerText || "").split("\n").filter(Boolean),
        leftSpread: lefts.length ? Math.max(...lefts) - Math.min(...lefts) : 0,
        bodyInsideBox: body.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom + 0.5,
      };
    });
    const initial = await readNotes();
    expect(initial).not.toBeNull();
    expect(initial!.boxes).toBe(1);
    expect(initial!.columnCount).toBe("auto");
    expect(initial!.display).toBe("block");
    expect(initial!.fontSizePt).toBeGreaterThanOrEqual(9.5);
    expect(initial!.lines.length).toBeGreaterThanOrEqual(9);
    expect(initial!.lines.every((line) => !line.includes("／"))).toBe(true);
    // 字下げ（全角 1 字）以内のずれだけ：4 段組みなら 40mm 以上ずれる。
    expect(initial!.leftSpread).toBeLessThan(20);
    expect(initial!.bodyInsideBox).toBe(true);

    // シートで 1 行ずつ足して編集し、保存後も 1 行ずつ再表示される。
    const manyLines = Array.from({ length: 18 }, (_, index) => `・追加の備考${index + 1}：検証用の文章です。`).join("\n");
    const editor = page.locator("#quote-preview [aria-label='備考']");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(manyLines);
    await editor.blur();
    await expect.poll(async () => (await readNotes())?.lines.length ?? 0).toBe(18);
    const edited = await readNotes();
    expect(edited!.lines[0]).toBe("・追加の備考1：検証用の文章です。");
    expect(edited!.leftSpread).toBeLessThan(20);

    const pdf = await page.pdf({ format: "A4", printBackground: true });
    expect(countPdfPages(pdf)).toBe(1);
    const scale = await page.evaluate(() => Number(document.querySelector<HTMLElement>(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale") || "1"));
    console.log("[remarks] fit scale with 18 lines:", scale);
    expect(scale).toBeGreaterThanOrEqual(0.82);
  });

  test("long-note canonical issuance PDF remains one A4 page", async ({ page }) => {
    const draft = JSON.stringify({
      customerName: "Long Issuance E2E KK",
      customerAddress: `東京都千代田区非常に長い住所検証 ${longText}`,
    });
    await page.addInitScript(([key, value]) => {
      window.sessionStorage.setItem(key!, value!);
    }, [QUOTATION_DRAFT_KEY, draft]);
    await page.goto("/quote");
    await page.getByTestId("fill-test-data").click();
    await page.locator('[aria-label="備考"]').fill(`備考検証。`.repeat(40));
    await expect(page.getByTestId("save-history")).toBeEnabled();
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".quote-a4-fit")?.style.getPropertyValue("--quote-a4-fit-scale") || ""), { timeout: 5000 }).not.toBe("");
    page.once("dialog", (dialog) => void dialog.accept()); // 利益0円の確認
    await page.getByTestId("save-history").click();
    await expect(page.getByTestId("issue-success")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => Boolean(document.getElementById("quote-pdf-capture-host")))).toBe(false);

    const downloadPromise = page.waitForEvent("download");
    await page.getByTestId("print-pdf").click();
    const download = await downloadPromise;
    const issuedPdf = readFileSync(await download.path());
    expect(countPdfPages(issuedPdf)).toBe(1);
  });
});

function countPdfPages(pdf: Buffer): number {
  const text = pdf.toString("latin1");
  const matches = text.match(/\/Type\s*\/Page(?![s/])/g);
  return matches ? matches.length : 0;
}
