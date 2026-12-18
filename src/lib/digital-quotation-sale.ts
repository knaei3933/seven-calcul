import { type Decimal, parseDecimal, roundUp1 } from "./decimal";
import { GRAVURE_SALES_LINE_FIELDS, quotationLineTotal, quotationSalesTax, roundQuotationFilmAmount } from "./quotation-pricing";
import type { QuotationRecordInput } from "./quotation-shared";

const salesTotals = ["pricePerPiece", "subtotal", "tax", "grandTotal"] as const;
const saleBasis = ["quantity", "filmOrderLengthM", "bulkUsageMl", "targetMargin", "taxRatePercent", ...salesTotals] as const;
const storedSaleFields = saleBasis.filter((field) => field !== "bulkUsageMl");
const displayFields = [
  ...GRAVURE_SALES_LINE_FIELDS,
  ["setupQuantity", "setupQuantity"],
  ["copperColorCount", "copperColorCount"],
  ["customQuantity", "customQuantity"],
  ["adjustmentDisplay", "adjustment"],
  ["pricePerPieceDisplay", "pricePerPiece"],
  ["subtotalDisplay", "subtotal"],
  ["taxDisplay", "tax"],
  ["grandTotalDisplay", "grandTotal"],
] as const;

type DisplayField = (typeof displayFields)[number][0];
type DisplayKey = (typeof displayFields)[number][1];
type SaleValue = (typeof saleBasis)[number] | DisplayField;
type StoredDigitalSale = Pick<QuotationRecordInput, (typeof storedSaleFields)[number] | "quotationNumber" | "payload">;

export function digitalSalesDisplay(display: Record<DisplayKey, string>): Record<DisplayField, string> {
  return Object.fromEntries(displayFields.map(([field, key]) => [field, display[key]])) as Record<DisplayField, string>;
}

export function parseSalesDisplay(value: unknown): Decimal | null {
  return parseDecimal(typeof value === "string" ? value.trim() : value);
}

export function mismatchedDigitalSalesDisplay(
  actual: Record<string, unknown>,
  expected: Record<DisplayField, string>,
): DisplayField[] {
  return displayFields.map(([field]) => field).filter((field) => {
    const value = actual[field];
    return expected[field] === "-"
      ? value !== "-" && !parseSalesDisplay(value)?.isZero()
      : !parseSalesDisplay(value)?.eq(expected[field]);
  });
}

function saleValue(field: SaleValue, value: unknown): Decimal | null {
  return parseSalesDisplay(field === "adjustmentDisplay" && value === "-" ? "0" : value);
}

export function matchesIssuedDigitalQuotationSale(
  basis: Pick<StoredDigitalSale, "payload"> & Partial<Record<(typeof storedSaleFields)[number], unknown>>,
  original: StoredDigitalSale,
): boolean {
  const equals = (field: SaleValue, submitted: unknown, stored: unknown) => {
    const value = saleValue(field, stored);
    return value !== null && (field === "adjustmentDisplay" || value.gte(0))
      && saleValue(field, submitted)?.eq(value);
  };
  return storedSaleFields.every((field) => equals(field, basis[field], original[field]))
    && displayFields.every(([field]) => equals(field, basis.payload[field], original.payload[field]))
    && salesTotals.every((field) => equals(field, original.payload[`${field}Display`], original[field]));
}

export function issuedDigitalSalesDisplay(original: StoredDigitalSale) {
  return Object.fromEntries(displayFields.map(([field]) => [field, original.payload[field]]));
}

export type DigitalQuotationSale = {
  quotationNumber: string;
  validUntil: string;
  revisionOf?: string;
  values: Record<SaleValue, string>;
};

/** 세금만 고치면 판매 금액이 성립하는 경우, 거절 원인을 세금으로 알려 주는 문구를 만든다(금액 규칙은 그대로). */
export function digitalSaleTaxMismatchMessage(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object") return null;
  const basis = raw as Record<string, unknown>;
  const subtotal = parseSalesDisplay(basis.subtotal);
  const rate = parseSalesDisplay(basis.taxRatePercent);
  if (!subtotal || !rate || !basis.payload || typeof basis.payload !== "object") return null;
  const tax = quotationSalesTax(subtotal, rate.div(100));
  if (parseSalesDisplay(basis.tax)?.eq(tax)) return null;
  const corrected = { tax: tax.toString(), grandTotal: subtotal.plus(tax).toString() };
  if (!readDigitalQuotationSale({
    ...basis,
    ...corrected,
    payload: { ...basis.payload, taxDisplay: corrected.tax, grandTotalDisplay: corrected.grandTotal },
  })) return null;
  return `消費税額が税率計算（${rate.toString()}%）と一致しません。`;
}

/** Both sale approval and issuance use the same displayed lines and arithmetic. */
export function readDigitalQuotationSale(
  raw: unknown,
  issuedQuote?: StoredDigitalSale,
): DigitalQuotationSale | null {
  if (raw === null || typeof raw !== "object") return null;
  const basis = raw as Record<string, unknown>;
  const { quotationNumber, validUntil } = basis;
  if (typeof quotationNumber !== "string" || !quotationNumber.trim()
    || typeof validUntil !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)
    || !basis.payload || typeof basis.payload !== "object") return null;
  const payload = basis.payload as Record<string, unknown>;
  const entries = [
    ...saleBasis.map((field) => [field, basis[field]] as const),
    ...displayFields.map(([field]) => [field, payload[field]] as const),
  ];
  const parsed = entries.map(([field, rawValue]) => [field, saleValue(field, rawValue)] as const);
  if (parsed.some(([field, value]) => !value || (field !== "adjustmentDisplay" && value.lt(0)))) return null;
  const sale = Object.fromEntries(parsed) as Record<SaleValue, Decimal>;
  if (!sale.quantity.gt(0) || !sale.customQuantity.gt(0) || !sale.targetMargin.gt(0) || !sale.targetMargin.lt(1)
    || salesTotals.some((field) => !sale[field].eq(sale[`${field}Display`]))) return null;

  const values = Object.fromEntries(parsed.map(([field, value]) => [field, value!.toString()])) as Record<SaleValue, string>;
  if (issuedQuote && matchesIssuedDigitalQuotationSale({ ...basis, payload }, issuedQuote)) {
    return { quotationNumber, validUntil, revisionOf: issuedQuote.quotationNumber, values };
  }

  const lineTotal = quotationLineTotal({
    fillingAmount: sale.fillingAmountDisplay,
    bulkAmount: sale.bulkAmountDisplay,
    setupAmount: sale.setupAmountDisplay,
    filmAmount: sale.filmAmountDisplay,
    copperAmount: sale.copperAmountDisplay,
    customAmount: sale.customAmountDisplay,
  });
  const matchesLine = (amount: Decimal, unit: Decimal, quantity: Decimal) => quantity.gt(0)
    ? amount.eq(unit.times(quantity)) || unit.eq(amount.div(quantity))
    : amount.isZero() && unit.isZero();
  const bulkMatches = matchesLine(sale.bulkAmountDisplay, sale.bulkUnitDisplay, sale.bulkUsageMl)
    || (sale.bulkUsageMl.gt(0) && sale.bulkUnitDisplay.eq(roundUp1(sale.bulkAmountDisplay.div(sale.bulkUsageMl))));
  const subtotal = lineTotal.plus(sale.adjustmentDisplay);
  // 販売単価는 두 가지 정합 의미를 모두 인정한다:
  // ① 소계 ÷ 수량(판매가 패널: 줄 고정 + 端数調整 흡수 시 실제 청구 단가)
  // ② 줄 합 ÷ 수량(구판 자동 계산·명질 편집 흐름). 어느 쪽이든 산술적으로 일관된다.
  const unitPriceMatches = sale.pricePerPiece.eq(sale.subtotal.div(sale.quantity))
    || sale.pricePerPiece.eq(lineTotal.div(sale.quantity));
  if (!matchesLine(sale.fillingAmountDisplay, sale.fillingUnitDisplay, sale.quantity)
    || !bulkMatches
    || !matchesLine(sale.setupAmountDisplay, sale.setupUnitDisplay, sale.setupQuantity)
    || !matchesLine(sale.copperAmountDisplay, sale.copperUnitDisplay, sale.copperColorCount)
    || !matchesLine(sale.customAmountDisplay, sale.customUnitDisplay, sale.customQuantity)
    || !sale.filmAmountDisplay.eq(roundQuotationFilmAmount(sale.filmUnitDisplay, sale.filmOrderLengthM))
    || !sale.filmPouchUnitDisplay.eq(sale.filmAmountDisplay.div(sale.quantity))
    || !unitPriceMatches
    || !sale.subtotal.eq(subtotal)
    || !sale.grandTotal.eq(subtotal.plus(sale.tax))) return null;

  let revisionOf: string | undefined;
  if (!sale.tax.eq(quotationSalesTax(subtotal, sale.taxRatePercent.div(100)))) {
    // Older issues could store the difference between the entered gross and the net as tax.
    // Only the original issued tax basis qualifies, and the signature binds its quotation number.
    const taxBasis = ["subtotal", "tax", "grandTotal", "taxRatePercent"] as const;
    if (!issuedQuote || !taxBasis.every((field) => parseSalesDisplay(issuedQuote[field])?.eq(sale[field]))) return null;
    revisionOf = issuedQuote.quotationNumber;
  }
  return {
    quotationNumber,
    validUntil,
    ...(revisionOf ? { revisionOf } : {}),
    values,
  };
}
