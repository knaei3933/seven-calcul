import { describe, expect, it } from "vitest";
import { formatQuoteNotesForSheet, parseQuoteNotesFromSheet, splitQuoteNotes } from "@/lib/quote-notes";

const stored = [
  "ご入金およびデータ入稿後に正式受注処理となります。",
  "お振込手数料は御社負担にてお願い申し上げます。",
  "【出来高について】",
  "1. 製造工程の特性上、出来高に過不足が生じる場合があります。",
  "2. 過不足が10%以内の場合は、ご注文数量にて請求いたします。",
].join("／");

describe("見積書の備考（1 項目 1 行の縦並び）", () => {
  it("「／」区切りの保存値を項目ごとに分け、空の項目を除く", () => {
    expect(splitQuoteNotes(" A／／B ／\nC ")).toEqual(["A", "B", "C"]);
    expect(splitQuoteNotes("")).toEqual([]);
  });

  it("シートでは 1 項目 1 行で、通常項目に「・」、番号付き項目は字下げ、見出しはそのまま", () => {
    expect(formatQuoteNotesForSheet(stored).split("\n")).toEqual([
      "・ご入金およびデータ入稿後に正式受注処理となります。",
      "・お振込手数料は御社負担にてお願い申し上げます。",
      "【出来高について】",
      "　1. 製造工程の特性上、出来高に過不足が生じる場合があります。",
      "　2. 過不足が10%以内の場合は、ご注文数量にて請求いたします。",
    ]);
  });

  it("表示形式を編集せずに戻すと保存値と同じになる（往復で崩れない）", () => {
    expect(parseQuoteNotesFromSheet(formatQuoteNotesForSheet(stored))).toBe(stored);
  });

  it("シートで行を足す・消すと、行の区切りが「／」の保存形式になる", () => {
    const edited = "・ご入金およびデータ入稿後に正式受注処理となります。\n\n・新しい備考\r\n　1. 番号付き";
    expect(parseQuoteNotesFromSheet(edited)).toBe("ご入金およびデータ入稿後に正式受注処理となります。／新しい備考／1. 番号付き");
    expect(parseQuoteNotesFromSheet("  \n ・ \n")).toBe("");
  });
});
