// 見積書「備考」の表示・編集用ヘルパー。
// 保存形式は従来どおり「／」区切りの 1 文字列（既存の見積・履歴データと互換）。
// A4 シート上では 1 項目 1 行の縦並び（先頭に「・」）で表示し、編集結果を保存形式へ戻す。

export const QUOTE_NOTES_SEPARATOR = "／";
const BULLET = "・";

/** 見出し（【…】）と番号付き項目（1. / 1） / ①）には「・」を付けない。 */
function hasOwnMarker(item: string): boolean {
  return /^【.*】$/.test(item) || /^(\d+|[０-９]+)[.．)）]/.test(item) || /^[①-⑳]/.test(item);
}

export function splitQuoteNotes(notes: string): string[] {
  return notes
    .split(/[／\r\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** シート表示用：1 項目 1 行。番号付き項目は見出しの下に字下げする。 */
export function formatQuoteNotesForSheet(notes: string): string {
  return splitQuoteNotes(notes)
    .map((item) => {
      if (/^【.*】$/.test(item)) return item;
      if (hasOwnMarker(item)) return `　${item}`;
      return `${BULLET}${item}`;
    })
    .join("\n");
}

/** シートで編集された文字列（改行区切り・「・」付き）を保存形式へ戻す。 */
export function parseQuoteNotesFromSheet(text: string): string {
  return text
    .split(/[／\r\n]+/)
    .map((line) => line.trim().replace(/^[・•]\s*/, "").trim())
    .filter((line) => line.length > 0)
    .join(QUOTE_NOTES_SEPARATOR);
}
