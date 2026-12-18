"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { D, Decimal, parseDecimal, sum } from "@/lib/decimal";
import { formatCurrency, formatNumber } from "@/lib/serialization";
import {
  buildRecalculatedQuotationDraft,
  QUOTATION_DRAFT_KEY,
  parseQuotationDraft,
  type QuotationDraft,
} from "@/lib/quotation-draft";
import { isCalculationRequest } from "@/lib/calculation-provenance";
import { digitalSalesDisplay, mismatchedDigitalSalesDisplay } from "@/lib/digital-quotation-sale";
import {
  DEFAULT_FILM_COMPOSITION,
  QUOTATION_RESTORE_KEY,
  SIMULATOR_STALE_STATUS_KEY,
} from "@/lib/quotation-shared";
import { CONNECTED_FILLING_SURCHARGE, sizeMaster } from "@/lib/constants";
import { allocateGravureSales, BULK_SELLING_MARKUP, calculateCopperQuotation, calculateCustomQuotationTotal, clampGravureFilmMeterUnit, COPPER_SELLING_MARKUP, COPPER_TARGET_MARGIN_RATE, GRAVURE_SALES_LINE_FIELDS, quotationLineTotal, quotationSalesTax, quotationSubtotalFromGrandTotal, roundQuotationFilmAmount, type GravureSalesLineField } from "@/lib/quotation-pricing";
import { shortIssuerContactName } from "@/lib/issuer-contact";
import { fileNameFromContentDisposition } from "@/lib/content-disposition";
import {
  quotationOwnerProfile,
  type QuoteOwnerProfile,
} from "@/lib/quote-owner-profiles";
import type { CustomerMaster } from "@/lib/quotation-shared";
import type { QuotationOwnerDomain } from "@/lib/quotation-shared";
import { buildQuotationPdfFileName, type FilmQuotationData } from "@/lib/film-quotation";
import { measureQuoteOverflow } from "@/lib/quote-overflow";

const LAST_CHECKLIST_URL_KEY = "pouch-last-checklist-url-v1";
const ACTIVE_REVISION_KEY = "pouch-active-quotation-revision-v1";
import type { PurchaseOrderSnapshot } from "@/lib/purchase-order";
import type { CalculationChecklistSnapshot } from "@/lib/calculation-checklist";
import type { CalculationInput, CostResult } from "@/lib/calculation";
import type { CanonicalPublicProjection, ReturnedPublicProjection } from "@/lib/gravure-price-store";
import { serializeQuotationPreviewToHtmlDocument } from "@/lib/quote-preview-svg";
import { formatQuoteNotesForSheet, parseQuoteNotesFromSheet } from "@/lib/quote-notes";

type GravureMarginCosts = {
  processingCostTotal: string;
  filmCostTotal: string;
};

type QuoteForm = {
  quotationNumber: string;
  revisionOf: string;
  issueDate: string;
  validUntil: string;
  customerName: string;
  customerContact: string;
  customerCode: string;
  customerPostalCode: string;
  customerAddress: string;
  customerTelephone: string;
  customerFax: string;
  customerEmail: string;
  documentEnglish: string;
  documentHeading: string;
  issuerName: string;
  issuerEnglishName: string;
  issuerPostalCode: string;
  issuerAddress: string;
  issuerTelephone: string;
  issuerFax: string;
  issuerWebsite: string;
  greeting: string;
  productName: string;
  sizeSummary: string;
  fillingItemName: string;
  fillingItemDescription: string;
  fillingUnitDisplay: string;
  fillingAmountDisplay: string;
  bulkItemName: string;
  bulkItemDescription: string;
  customItemName: string;
  customItemDescription: string;
  customLotCost: string;
  setupItemName: string;
  setupItemDescription: string;
  setupCost: string;
  setupQuantity: string;
  customQuantity: string;
  customUnitDisplay: string;
  customAmountDisplay: string;
  printingMethod: string;
  copperItemName: string;
  copperItemDescription: string;
  copperUnitDisplay: string;
  copperAmountDisplay: string;
  copperPlateCostPerPiece: string;
  copperPlateCostYen: string;
  sascheCandidateId: string;
  sascheCandidatesJson: string;
  sascheOverToleranceReason: string;
  copperColorCount: string;
  orderPatternCount: string;
  deliverablePatternLengthM: string;
  recommendedQuantity: string;
  filmItemName: string;
  filmItemDescription: string;
  filmComposition: string;
  filmUnitDisplay: string;
  filmPouchUnitDisplay: string;
  filmAmountDisplay: string;
  roundingItemName: string;
  roundingItemDescription: string;
  adjustmentDisplay: string;
  pricePerPieceDisplay: string;
  subtotalLabel: string;
  subtotalDisplay: string;
  taxLabel: string;
  taxDisplay: string;
  grandTotalLabel: string;
  grandTotalDisplay: string;
  quantity: string;
  skuNames: string[];
  fillingCostPerPiece: string;
  bulkCostPerPiece: string;
  bulkUnitDisplay: string;
  bulkAmountDisplay: string;
  setupUnitDisplay: string;
  setupAmountDisplay: string;
  pricingFillingCostPerPiece: string;
  filmCostPerPiece: string;
  filmMeterPrice: string;
  filmOrderLengthM: string;
  calculationFilmTotal: string;
  savedGravureMarginBase: (GravureMarginCosts & {
    quantity: string;
    connectedChambers?: number;
    sales?: { margin: string; lines: Record<GravureSalesLineField, string> };
  }) | null;
  targetMargin: string;
  taxRatePercent: string;
  deliveryDate: string;
  paymentTerms: string;
  shippingTerms: string;
  notes: string;
  sealText: string;
  footerNote: string;
  purchaseOrderJson: string;
  calculationRequestJson: string;
  digitalFilmPriceApproval: string;
  pricingSnapshotJson: string;
};

type QuoteFormStringKey = {
  [K in keyof QuoteForm]: QuoteForm[K] extends string ? K : never;
}[keyof QuoteForm];

const automaticPriceDisplay = {
  pricePerPieceDisplay: "",
  fillingUnitDisplay: "",
  fillingAmountDisplay: "",
  bulkUnitDisplay: "",
  bulkAmountDisplay: "",
  setupUnitDisplay: "",
  setupAmountDisplay: "",
  filmUnitDisplay: "",
  filmPouchUnitDisplay: "",
  filmAmountDisplay: "",
  copperUnitDisplay: "",
  copperAmountDisplay: "",
  customUnitDisplay: "",
  customAmountDisplay: "",
  adjustmentDisplay: "",
  subtotalDisplay: "",
  taxDisplay: "",
  grandTotalDisplay: "",
};

const MANUAL_DISPLAY_KEYS = Object.keys(automaticPriceDisplay) as QuoteFormStringKey[];

class QuotationPdfError extends Error {}

async function fetchBinary(url: string): Promise<ArrayBuffer | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return await response.arrayBuffer();
  } catch {
    return null;
  }
}

async function generateQuotationPdfFromPreview(): Promise<Blob> {
  const preview = document.getElementById("quote-preview");
  if (!(preview instanceof HTMLElement)) {
    throw new QuotationPdfError("見積書プレビューが見つかりませんでした。もう一度お試しください。");
  }
  const fit = preview.querySelector<HTMLElement>(".quote-a4-fit");
  const fitScale = Math.min(Number.parseFloat(
    fit ? getComputedStyle(fit).getPropertyValue("--quote-a4-fit-scale") : "1",
  ) || 1, 1);
  if (!Number.isFinite(fitScale) || fitScale < 0.82) {
    throw new QuotationPdfError("見積書の内容がA4 1ページに収まりません。SKU数・品名・説明文・備考を短くしてください。");
  }
  const htmlDocument = serializeQuotationPreviewToHtmlDocument(preview, fitScale);
  let response: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    response = await fetch("/api/quotations/preview-pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: htmlDocument, fitScale }),
    });
    if (response.status !== 429) break;
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
  }
  if (!response || !response.ok) {
    const payload = response ? await response.json().catch(() => null) as { message?: string } | null : null;
    throw new QuotationPdfError(payload?.message ?? "見積書のA4 PDFを作成できませんでした。もう一度お試しください。");
  }
  const bytes = await response.arrayBuffer();
  const blob = new Blob([bytes], { type: "application/pdf" });
  if (blob.size === 0) throw new QuotationPdfError("見積書のA4 PDFを作成できませんでした。もう一度お試しください。");
  return blob;
}

async function getStoredQuotationPdf(
  recordId: number,
  fallbackFileName: string,
): Promise<{ blob: Blob; fileName: string }> {
  let response: Response;
  try {
    response = await fetch(`/api/quotations/${recordId}/pdf`, { cache: "default" });
  } catch {
    throw new QuotationPdfError("発行済みPDFを取得できませんでした。もう一度お試しください。");
  }
  if (response.status === 404) {
    throw new QuotationPdfError("発行済みPDFが見つかりません。見積書を再度発行してください。");
  }
  if (!response.ok) {
    throw new QuotationPdfError("発行済みPDFを取得できませんでした。もう一度お試しください。");
  }
  const blob = await response.blob().catch(() => null);
  if (!blob || blob.size === 0) {
    throw new QuotationPdfError("発行済みPDFを取得できませんでした。もう一度お試しください。");
  }
  return {
    blob,
    fileName: fileNameFromContentDisposition(
      response.headers.get("Content-Disposition") ?? "",
      fallbackFileName,
    ),
  };
}

function downloadPdfBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

const pouchDesignLabels: Record<string, string> = {
  round: "ラウンド型",
  circle: "丸型",
  tube: "チューブ型",
  bottle: "ボトル型",
  xraRound: "Xraラウンド型",
  mouthWash: "マウスウォッシュ型",
};

function telephoneDigits(value: string): string {
  return value.replace(/\D/g, "");
}

function pouchDesignLabel(calculationRequestJson: string): string {
  try {
    const parsed = JSON.parse(calculationRequestJson) as {
      spec?: { sizeKey?: string };
    };
    const design = sizeMaster[parsed.spec?.sizeKey as keyof typeof sizeMaster]?.design;
    return design ? pouchDesignLabels[design] ?? "" : "";
  } catch {
    return "";
  }
}

// 旧draftで保存された「先払い」を新しい基本条件へ置き換える。
// 履歴レコードは書き換えず、見積書編集画面の表示・新規発行値のみ対象。
const normalizeQuotePaymentTerms = (value: string): string =>
  value.trim() === "先払い" ? "従来通り" : value;

const DIGITAL_DELIVERY_DATE = "データ校了後約２か月";
const GRAVURE_DELIVERY_DATE = "データ校了後約３か月";


const defaultQuote: QuoteForm = {
  quotationNumber: "",
  revisionOf: "",
  issueDate: "",
  validUntil: "",
  customerName: "",
  customerContact: "",
  customerCode: "",
  customerPostalCode: "",
  customerAddress: "",
  customerTelephone: "",
  customerFax: "",
  customerEmail: "",
  documentEnglish: "QUOTATION",
  documentHeading: "お見積書",
  issuerName: "",
  issuerEnglishName: "",
  issuerPostalCode: "",
  issuerAddress: "",
  issuerTelephone: "",
  issuerFax: "",
  issuerWebsite: "",
  greeting: "平素より格別のお引き立てを賜り、厚く御礼申し上げます。下記の通りお見積りを申し上げます。",
  productName: "パウチ製品",
  sizeSummary: "50×60mm / 1連",
  fillingItemName: "充填・加工費",
  fillingItemDescription: "バルク充填および加工に必要な一式",
  fillingUnitDisplay: "",
  fillingAmountDisplay: "",
  bulkItemName: "バルク費用",
  bulkItemDescription: "充填液体材料（当社販売時のみ）",
  customItemName: "金型費用",
  customItemDescription: "カスタム金型制作一式（ロット1回）",
  setupItemName: "セットアップ費用",
  setupItemDescription: "セットアップ制作一式",
  customLotCost: "0",
  setupCost: "0",
  setupQuantity: "1",
  customQuantity: "1",
  customUnitDisplay: "",
  customAmountDisplay: "",
  printingMethod: "digital",
  copperItemName: "新規銅版費",
  copperItemDescription: "グラビア印刷用新規銅版一式（版費は発注数量へ配賦）",
  copperUnitDisplay: "",
  copperAmountDisplay: "",
  copperPlateCostPerPiece: "0",
  copperPlateCostYen: "0",
  sascheCandidateId: "",
  sascheCandidatesJson: "[]",
  sascheOverToleranceReason: "",
  copperColorCount: "0",
  orderPatternCount: "0",
  deliverablePatternLengthM: "0",
  recommendedQuantity: "",
  filmItemName: "フィルム費用",
  filmItemDescription: "発注ロットに応じた単価を適用したフィルム製作・物流の一式",
  filmComposition: DEFAULT_FILM_COMPOSITION,
  filmUnitDisplay: "",
  filmPouchUnitDisplay: "",
  filmAmountDisplay: "",
  roundingItemName: "端数調整",
  roundingItemDescription: "合計金額に端数が生じた場合のみ調整します。",
  adjustmentDisplay: "",
  pricePerPieceDisplay: "",
  subtotalLabel: "小計（税抜）",
  subtotalDisplay: "",
  taxLabel: "",
  taxDisplay: "",
  grandTotalLabel: "合計（税込）",
  grandTotalDisplay: "",
  quantity: "10000",
  skuNames: [""],
  fillingCostPerPiece: "0",
  bulkCostPerPiece: "0",
  bulkUnitDisplay: "",
  bulkAmountDisplay: "",
  setupUnitDisplay: "",
  setupAmountDisplay: "",
  pricingFillingCostPerPiece: "",
  filmCostPerPiece: "0",
  filmMeterPrice: "0",
  filmOrderLengthM: "0",
  calculationFilmTotal: "0",
  savedGravureMarginBase: null,
  targetMargin: "0.4",
  taxRatePercent: "10",
  deliveryDate: DIGITAL_DELIVERY_DATE,
  paymentTerms: "従来通り",
  shippingTerms: "御社1か所納品",
  notes: [
    "初回製作時は、バルクサンプルを株式会社セブン化学 責任技術者：福井　健二 宛にご送付ください。",
    "上記金額には充填・加工費・フィルム費用および該当する初期費用（銅版・金型）を含みます。仕様変更時は再度お見積りいたします。",
    "ご入金およびデータ入稿後に正式受注処理となります。",
    "バルク支給時の容器処分費用が発生する場合は実費を請求いたします。",
    "お振込手数料は御社負担にてお願い申し上げます。",
    "金型・版は受注より1年間保管いたします。",
    "【出来高について】",
    "1. 製造工程の特性上、最終的な出来高はご注文数量に対し±10%程度の過不足が生じる場合があります。",
    "2. 過不足が10%以内の場合は、実際の出来高数量にて納品し、ご注文数量にて請求いたします（過不足に対する返金・追加請求は行いません）。",
    "3. 過不足が10%を超えた場合のみ、超過分×充填単価にて不足分は返金、過剰分は追加請求いたします。",
  ].join("／"),
  sealText: "検討済",
  footerNote: "本お見積りに関するご不明点は、下記連絡先までお気軽にお問い合わせください。",
  purchaseOrderJson: "",
  calculationRequestJson: "",
  digitalFilmPriceApproval: "",
  pricingSnapshotJson: "",
};

const CUSTOMER_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type FillingRoom = {
  position: number;
  liquidName: string;
  fillMl: string;
};

type FillingSpecDisplay = {
  summary: string;
  roomUnits: string[];
  roomGrid: boolean;
};

function fillingRoomSignature(room: FillingRoom): string {
  return `${room.liquidName.trim()}\u0000${D(room.fillMl).toString()}`;
}

function buildFillingSpecDisplay(
  snapshot: CalculationChecklistSnapshot,
  displaySkuName: (index: number, fallback: string) => string,
): FillingSpecDisplay {
  const method = snapshot.fillingMethod === "pressure" ? "加圧充填" : "ホッパ充填";
  const suffix = `（${method}・gは比重1で換算）`;
  const skuRoomSets = (snapshot.chambersBySku ?? []).map((rooms, index) => ({ rooms, index }));
  const roomSets = skuRoomSets.some(({ rooms }) => rooms.length > 0)
    ? skuRoomSets.filter(({ rooms }) => rooms.length > 0)
    : snapshot.chambers?.length
      ? [{ rooms: snapshot.chambers as FillingRoom[], index: null as number | null }]
      : [];
  const hasRoomVariation = roomSets.some(({ rooms }) => (
    new Set(rooms.map((room) => fillingRoomSignature(room as FillingRoom))).size > 1
  ));

  if (!hasRoomVariation) {
    const fills = snapshot.skus?.map((sku) => sku.fillMlPerChamber) ?? [];
    const quantities = snapshot.skus?.map((sku) => sku.quantity) ?? [];
    const uniformFill = fills.length > 0 && fills.every((fill) => fill === fills[0])
      ? fills[0]
      : null;
    const weightedFillPerPouch = fills.length === quantities.length && quantities.length > 0
      ? sum(fills.map((fill, index) => D(fill).times(D(quantities[index]))))
        .div(sum(quantities.map((quantity) => D(quantity))))
        .times(snapshot.connectedChambers)
      : null;
    const totalFill = formatNumber(weightedFillPerPouch?.toString() ?? snapshot.totalFillMlPerPouch);
    return {
      summary: `合計 ${totalFill}g/枚${suffix}`,
      roomUnits: [],
      roomGrid: false,
    };
  }

  const configurationGroups = new Map<string, {
    rooms: FillingRoom[];
    skuIndexes: Array<number | null>;
  }>();
  for (const { rooms, index } of roomSets) {
    const fillingRooms = rooms.map((room) => room as FillingRoom);
    const signature = fillingRooms.map(fillingRoomSignature).join("\u0001");
    const group = configurationGroups.get(signature) ?? { rooms: fillingRooms, skuIndexes: [] };
    group.skuIndexes.push(index);
    configurationGroups.set(signature, group);
  }
  const configurations = Array.from(configurationGroups.values());

  if (configurations.length === 1) {
    const [configuration] = configurations;
    const roomUnits = configuration!.rooms.map((room) => (
      `室${room.position} ${room.liquidName.trim() || `液${room.position}`} ${formatNumber(room.fillMl)}g`
    ));
    const totalFill = sum(configuration!.rooms.map((room) => D(room.fillMl))).toString();
    return {
      summary: `＝ ${formatNumber(totalFill)}g/枚${suffix}`,
      roomUnits,
      roomGrid: false,
    };
  }

  const roomUnits = configurations.flatMap((configuration, configurationIndex) => {
    const names = configuration.skuIndexes
      .filter((index): index is number => index !== null)
      .map((index, order) => displaySkuName(index, snapshot.skus?.[index]?.name || `構成${order + 1}`));
    const label = names.length ? `構成${configurationIndex + 1}（${[...new Set(names)].join("・")}）・` : "共通構成・";
    return configuration.rooms.map((room) => (
      `${label}室${room.position} ${room.liquidName.trim() || `液${room.position}`} ${formatNumber(room.fillMl)}g`
    ));
  });
  return {
    summary: `SKU構成により1枚あたりの充填量が異なります${suffix}`,
    roomUnits,
    roomGrid: true,
  };
}

const DEFAULT_OWNER_PROFILE = quotationOwnerProfile("seven")!;
const SEVEN_BULK_SAMPLE_NOTE = "初回製作時は、バルクサンプルを株式会社セブン化学 責任技術者：福井　健二 宛にご送付ください。";
function quoteFormDefaults(profile: QuoteOwnerProfile | null | undefined): QuoteForm {
  const owner = profile ?? DEFAULT_OWNER_PROFILE;
  const hasResolvedOwner = Boolean(profile);
  const ownerDocumentDefaults = {
    issuerName: hasResolvedOwner ? owner.legalName : "",
    issuerEnglishName: hasResolvedOwner ? owner.englishName : "",
    issuerPostalCode: hasResolvedOwner ? owner.postalCode : "",
    issuerAddress: hasResolvedOwner ? owner.address : "",
    issuerTelephone: hasResolvedOwner ? owner.telephone : "",
    issuerFax: hasResolvedOwner ? owner.fax : "",
    issuerWebsite: hasResolvedOwner ? owner.website : "",
    notes: hasResolvedOwner && owner.ownerDomain !== "seven"
      ? defaultQuote.notes
        .split("／")
        .filter((note) => note !== SEVEN_BULK_SAMPLE_NOTE)
        .join("／")
      : defaultQuote.notes,
  };
  return {
    ...defaultQuote,
    ...ownerDocumentDefaults,
  };
}

function enforceQuoteOwnerDocumentDefaults(
  form: QuoteForm,
  profile: QuoteOwnerProfile | null | undefined,
): QuoteForm {
  const ownerDefaults = quoteFormDefaults(profile);
  return profile
    ? {
      ...form,
      issuerName: ownerDefaults.issuerName,
      issuerEnglishName: ownerDefaults.issuerEnglishName,
      issuerPostalCode: ownerDefaults.issuerPostalCode,
      issuerAddress: ownerDefaults.issuerAddress,
      issuerTelephone: ownerDefaults.issuerTelephone,
      issuerFax: ownerDefaults.issuerFax,
      issuerWebsite: ownerDefaults.issuerWebsite,
      notes: ownerDefaults.notes,
    }
    : form;
}

function isFiniteNumber(value: string) {
  return parseDecimal(value) !== null;
}

const FILM_METER_PRICE_MIN = D(380);
const FILM_METER_PRICE_MAX = D(480);

function recommendedFilmMeterUnit(orderLength: string) {
  const length = D(orderLength);
  if (length.gte(1500)) return D(380);
  if (length.gte(1000)) return D(410);
  if (length.gte(500)) return D(450);
  return D(480);
}

function clampFilmMeterUnit(value: Decimal) {
  return Decimal.min(FILM_METER_PRICE_MAX, Decimal.max(FILM_METER_PRICE_MIN, value));
}

function isoDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function parseDisplayedNumber(raw: string) {
  return parseDecimal(raw.replace(/[,，]/g, "").replace(/[^\d.+-]/g, ""));
}

type EditableTextProps = {
  value: string;
  numericValue?: string;
  label: string;
  className?: string;
  multiline?: boolean;
  onCommit: (next: string, node: HTMLElement) => void;
};

function EditableText({ value, numericValue, label, className, multiline = false, onCommit }: EditableTextProps) {
  const nodeRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const node = nodeRef.current;
    if (node && document.activeElement !== node && node.textContent !== value) node.textContent = value;
  }, [value]);

  const commit = (node: HTMLElement) => {
    const next = node.textContent ?? "";
    if (next === value) return;
    if (numericValue !== undefined) {
      const entered = parseDisplayedNumber(next);
      const stored = parseDecimal(numericValue === "-" ? "0" : numericValue);
      if (entered && (stored?.eq(entered) || parseDisplayedNumber(value)?.eq(entered))) {
        node.textContent = value;
        return;
      }
    }
    onCommit(next, node);
  };

  const shared = {
    ref: (node: HTMLElement | null) => { nodeRef.current = node; },
    contentEditable: true,
    suppressContentEditableWarning: true,
    spellCheck: false,
    role: "textbox",
    tabIndex: 0,
    "aria-label": label,
    className: `sheet-editable ${multiline ? "multiline" : ""} ${className ?? ""}`,
    onBlur: (event: React.FocusEvent<HTMLElement>) => commit(event.currentTarget),
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === "Enter" && !multiline) {
        event.preventDefault();
        event.currentTarget.blur();
      }
      if (event.key === "Escape") {
        event.currentTarget.textContent = value;
        event.currentTarget.blur();
      }
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(event.currentTarget);
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
  };

  return <span {...shared} />;
}

export default function PrintableQuotationPage({
  approverName = "",
  initialQuotationNumber = "",
  ownerDomain = "seven",
  ownerProfile = DEFAULT_OWNER_PROFILE,
  salePriceApprovalAccess = false,
  issuerContact = {
    companyName: DEFAULT_OWNER_PROFILE.legalName,
    contactName: "",
    email: "",
    telephone: DEFAULT_OWNER_PROFILE.defaultContactTelephone,
  },
}: {
  approverName?: string;
  initialQuotationNumber?: string;
  ownerDomain?: QuotationOwnerDomain;
  ownerProfile?: QuoteOwnerProfile;
  salePriceApprovalAccess?: boolean;
  issuerContact?: {
    companyName: string;
    contactName: string;
    email: string;
    telephone: string;
  };
} = {}) {
  const router = useRouter();
  const quoteFitRef = useRef<HTMLDivElement | null>(null);
  const [form, setForm] = useState<QuoteForm>(() => quoteFormDefaults(ownerProfile));
  const [sourceVersion, setSourceVersion] = useState("");
  const [storageLoaded, setStorageLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState("");
  const [savedRecordId, setSavedRecordId] = useState<number | null>(null);
  const [savedQuotationNumber, setSavedQuotationNumber] = useState("");
  const [checklistUrl, setChecklistUrl] = useState("");
  const [checklistOpening, setChecklistOpening] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [issueSuccessMessage, setIssueSuccessMessage] = useState("");
  const [quoteDraftStale, setQuoteDraftStale] = useState(false);
  const [quoteDraftStaleReason, setQuoteDraftStaleReason] = useState("");
  const [digitalRecalculationRequired, setDigitalRecalculationRequired] = useState(false);
  const [recalculatingPrices, setRecalculatingPrices] = useState(false);
  const [pricesRecalculated, setPricesRecalculated] = useState(false);
  // 修正発行中にシミュレーター条件が変わった場合も警告を表示する（発行はブロックしない）。
  const [revisionSimulatorChanged, setRevisionSimulatorChanged] = useState(false);
  const [selectedCandidateShortage, setSelectedCandidateShortage] = useState(false);
  const [purchaseOrder, setPurchaseOrder] = useState<PurchaseOrderSnapshot | null>(null);
  const [calculationChecklistSnapshot, setCalculationChecklistSnapshot] = useState<CalculationChecklistSnapshot | null>(null);
  const [sampleBulkRequired, setSampleBulkRequired] = useState(false);
  const [customerMasterStatus, setCustomerMasterStatus] = useState<{ loading: boolean; found: boolean; message: string; saving: boolean }>({
    loading: false,
    found: false,
    message: "",
    saving: false,
  });
  const [customerSearchTerm, setCustomerSearchTerm] = useState("");
  const [customerSearchResults, setCustomerSearchResults] = useState<CustomerMaster[]>([]);
  const [customerSearchVisibleCount, setCustomerSearchVisibleCount] = useState(50);
  const [customerSearchOpen, setCustomerSearchOpen] = useState(false);
  const customerSearchRequestRef = useRef(0);
  const customerSearchRef = useRef<HTMLFormElement | null>(null);
  const issuanceInFlightRef = useRef(false);
  const pdfDownloadInFlightRef = useRef(false);
  const [pdfDownloading, setPdfDownloading] = useState(false);
  const [customerSearchStatus, setCustomerSearchStatus] = useState<"idle" | "loading" | "error">("idle");
  const [customerCodeGenerating, setCustomerCodeGenerating] = useState(false);
  const [generatedCustomerCode, setGeneratedCustomerCode] = useState("");
  const customerInputsBeforeCodeIssueRef = useRef<Partial<QuoteForm> | null>(null);

  const searchCustomerMaster = async (query: string) => {
    const requestId = ++customerSearchRequestRef.current;
    setCustomerSearchStatus("loading");
    try {
      const response = await fetch(`/api/customers?q=${encodeURIComponent(query)}&limit=500`);
      const payload = await response.json();
      if (!response.ok || !Array.isArray(payload.customers)) throw new Error("search_failed");
      if (customerSearchRequestRef.current !== requestId) return;
      setCustomerSearchResults(payload.customers as CustomerMaster[]);
      setCustomerSearchVisibleCount(50);
      setCustomerSearchStatus("idle");
    } catch {
      if (customerSearchRequestRef.current !== requestId) return;
      setCustomerSearchResults([]);
      setCustomerSearchVisibleCount(50);
      setCustomerSearchStatus("error");
    }
  };

  const loadCustomerMaster = async () => {
    const code = form.customerCode.trim();
    if (!code) {
      setCustomerMasterStatus({ loading: false, found: false, message: "顧客コードを入力してください。", saving: false });
      return;
    }
    setCustomerMasterStatus({ loading: true, found: false, message: "", saving: false });
    try {
      const response = await fetch(`/api/customers/${encodeURIComponent(code)}`);
      const payload = await response.json();
      if (!response.ok || !payload.customer) throw new Error("not_found");
      const customer = payload.customer as {
        customerCode: string; customerName: string; customerPostalCode?: string;
        customerAddress?: string; customerContact?: string; customerTelephone?: string; customerFax?: string; customerEmail?: string;
      };
      applyPatch({
        customerCode: customer.customerCode,
        customerName: customer.customerName || "",
        customerPostalCode: customer.customerPostalCode || "",
        customerAddress: customer.customerAddress || "",
        customerContact: customer.customerContact || "",
        customerTelephone: customer.customerTelephone || "",
        customerFax: customer.customerFax || "",
        customerEmail: customer.customerEmail || "",
      });
      setCustomerMasterStatus({ found: false,  loading: false, message: `顧客コード ${code} を読み込みました。`, saving: false });
    } catch {
      setCustomerMasterStatus({ loading: false, found: false, message: "登録されていない顧客コードです。入力後に保存できます。", saving: false });
    }
  };

  const generateCustomerCode = async () => {
    setCustomerCodeGenerating(true);
    setCustomerMasterStatus({ loading: false, found: false, message: "", saving: false });
    // 비동기 요청 중에 다른 초기화가 끼어들어도 입력값을 되돌릴 수 있도록 클릭 시점 상태를 보관한다.
    customerInputsBeforeCodeIssueRef.current = {
      customerName: form.customerName,
      customerPostalCode: form.customerPostalCode,
      customerAddress: form.customerAddress,
      customerContact: form.customerContact,
      customerTelephone: form.customerTelephone,
      customerFax: form.customerFax,
      customerEmail: form.customerEmail,
    };
    try {
      const response = await fetch("/api/customers/next-code", { cache: "no-store" });
      const payload = await response.json();
      const code = typeof payload.customerCode === "string" ? payload.customerCode : "";
      if (!response.ok || !code) throw new Error("generate_failed");
      const backup = customerInputsBeforeCodeIssueRef.current;
      setForm((current) => ({
        ...current,
        customerCode: code,
        customerName: current.customerName.trim() || backup?.customerName || "",
        customerPostalCode: current.customerPostalCode.trim() || backup?.customerPostalCode || "",
        customerAddress: current.customerAddress.trim() || backup?.customerAddress || "",
        customerContact: current.customerContact.trim() || backup?.customerContact || "",
        customerTelephone: current.customerTelephone.trim() || backup?.customerTelephone || "",
        customerFax: current.customerFax.trim() || backup?.customerFax || "",
        customerEmail: current.customerEmail.trim() || backup?.customerEmail || "",
      }));
      setCustomerSearchTerm(code);
      setGeneratedCustomerCode(code);
      setCustomerMasterStatus({
        loading: false,
        found: false,
        message: `新規顧客コード ${code} を発行しました。入力済みの得意先情報を保持しています。`,
        saving: false,
      });
    } catch {
      setCustomerMasterStatus({
        loading: false,
        found: false,
        message: "顧客コードを発行できませんでした。",
        saving: false,
      });
    } finally {
      customerInputsBeforeCodeIssueRef.current = null;
      setCustomerCodeGenerating(false);
    }
  };

  const deleteCustomerMaster = async (code: string) => {
    if (!window.confirm(`顧客コード ${code} を削除しますか？\n過去の見積データは影響を受けません。`)) return;
    setCustomerMasterStatus((old) => ({ ...old, saving: true, message: "" }));
    try {
      const response = await fetch(`/api/customers/${encodeURIComponent(code)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      setCustomerMasterStatus({ loading: false, found: false, message: `顧客コード ${code} を削除しました。`, saving: false });
      setCustomerSearchResults((old) => old.filter((c) => c.customerCode !== code));
      if (form.customerCode === code) applyPatch({
        customerCode: "",
        customerName: "",
        customerPostalCode: "",
        customerAddress: "",
        customerContact: "",
        customerTelephone: "",
        customerFax: "",
        customerEmail: "",
      });
    } catch {
      setCustomerMasterStatus({ loading: false, found: false, message: "削除できませんでした。", saving: false });
    }
  };

  const saveCustomerMaster = async () => {
    const code = form.customerCode.trim();
    if (!code || !form.customerName.trim()) {
      setCustomerMasterStatus({ loading: false, found: false, message: "保存には顧客コードと会社名が必要です。", saving: false });
      return;
    }
    setCustomerMasterStatus((old) => ({ ...old, saving: true, message: "" }));
    try {
      const response = await fetch("/api/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerCode: code,
          customerName: form.customerName,
          customerPostalCode: form.customerPostalCode,
          customerAddress: form.customerAddress,
          customerContact: form.customerContact,
          customerTelephone: form.customerTelephone,
          customerFax: form.customerFax,
          customerEmail: form.customerEmail,
          mode: code === generatedCustomerCode ? "create" : "update",
        }),
      });
      if (response.status === 409) {
        const nextResponse = await fetch("/api/customers/next-code", { cache: "no-store" });
        const nextPayload = await nextResponse.json();
        const nextCode = typeof nextPayload.customerCode === "string" ? nextPayload.customerCode : "";
        if (!nextResponse.ok || !nextCode) throw new Error("regenerate_failed");
        setGeneratedCustomerCode(nextCode);
        applyPatch({ customerCode: nextCode });
        setCustomerSearchTerm(nextCode);
        setCustomerMasterStatus({
          loading: false,
          found: false,
          message: `顧客コード ${code} は既に使用されています。${nextCode} に変更して保存してください。`,
          saving: false,
        });
        return;
      }
      if (!response.ok) throw new Error();
      await searchCustomerMaster("");
      setCustomerMasterStatus({ found: false,  loading: false, message: `顧客コード ${code} を保存しました。`, saving: false });
    } catch {
      setCustomerMasterStatus({ loading: false, found: false, message: "顧客マスタを保存できませんでした。", saving: false });
    }
  };

  const clearCustomerSearch = () => {
    setCustomerSearchResults([]);
    setCustomerSearchVisibleCount(50);
    setCustomerSearchTerm("");
  };

  const selectCustomerMaster = (customer: CustomerMaster) => {
    // 失敗しても選択操作は妨げない。ランキングは次回表示時に反映されればよい。
    void fetch(`/api/customers/${encodeURIComponent(customer.customerCode)}/selection`, {
      method: "POST",
      cache: "no-store",
    }).catch(() => undefined);
    clearCustomerSearch();
    setGeneratedCustomerCode("");
    setCustomerSearchTerm(customer.customerCode);
    applyPatch({
      customerCode: customer.customerCode,
      customerName: customer.customerName,
      customerPostalCode: customer.customerPostalCode,
      customerAddress: customer.customerAddress,
      customerContact: customer.customerContact,
      customerTelephone: customer.customerTelephone,
      customerFax: customer.customerFax,
      customerEmail: customer.customerEmail,
    });
    setCustomerSearchTerm("");
    setCustomerSearchResults([]);
    setCustomerMasterStatus({ found: false,  loading: false, message: `顧客コード ${customer.customerCode} を読み込みました。`, saving: false });
  };

  useEffect(() => {
    const query = customerSearchTerm.trim();
    if (!query) return;
    const timer = window.setTimeout(() => {
      void searchCustomerMaster(query);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [customerSearchTerm]);

  const visibleCustomerSearchResults = useMemo(
    () => customerSearchResults.slice(0, customerSearchVisibleCount),
    [customerSearchResults, customerSearchVisibleCount],
  );

  const quotationOwnerPrefix = ownerDomain === "seven"
    ? "S7-"
    : ownerDomain === "kanei"
      ? "KT-"
      : "";

  const fillTestData = () => {
    const suffix = "0001";
    setForm((old) => ({
      ...old,
      // E2E issuance helpers need independent immutable quotation identities.
      quotationNumber: `${quotationOwnerPrefix}${Date.now().toString(36).toUpperCase()}`,
      customerCode: `TEST-${suffix}`,
      customerName: `テスト顧客株式会社 ${suffix}`,
      customerPostalCode: `10${suffix.slice(0, 2)}-0001`,
      customerAddress: `東京都千代田区テスト${suffix}-1-1`,
      customerContact: `テスト担当${suffix}`,
      customerTelephone: `03-${suffix.slice(0, 4)}-${suffix.slice(-4)}`,
      customerEmail: `test${suffix}@example.co.jp`,
      skuNames: old.skuNames.length
        ? old.skuNames.map((name, index) => name.trim() || `テスト製品${suffix}-${index + 1}`)
        : [`テスト製品${suffix}-1`],
    }));
    setCustomerMasterStatus({ loading: false, found: false, message: "テスト用入力を適用しました。", saving: false });
  };

  useEffect(() => {
    const fitForPrint = () => {
      const content = quoteFitRef.current;
      const sheet = content?.closest<HTMLElement>(".a4-sheet");
      if (!content || !sheet) return;

      const host = document.createElement("div");
      host.id = "quote-print-measure-host";
      host.setAttribute("aria-hidden", "true");
      document.body.dataset.quotePrintMeasure = "1";
      document.body.append(host);
      const clone = sheet.cloneNode(true) as HTMLElement;
      clone.removeAttribute("id");
      clone.style.removeProperty("--quote-a4-fit-scale");
      host.replaceChildren(clone);

      const cloneFit = clone.querySelector<HTMLElement>(".quote-a4-fit");
      const cloneStyle = getComputedStyle(clone);
      const reserved = (["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] as const)
        .reduce((total, key) => total + (Number.parseFloat(cloneStyle[key]) || 0), 0);
      const designHeightMm = 288;
      const budgetPx = designHeightMm * (96 / 25.4) - reserved;
      const overflow = measureQuoteOverflow(budgetPx, budgetPx, host);
      const measuredPx = Math.max(
        cloneFit ? Math.max(cloneFit.scrollHeight, cloneFit.offsetHeight) : 0,
        overflow.measuredHeight,
      );
      const rawScale = measuredPx > budgetPx && budgetPx > 0 ? budgetPx / measuredPx : 1;
      // 印刷メディアのフッター余白ずれに対する安全率。下限付近ではさらに縮めず発行エラーへ任せる。
      const scale = rawScale > 0.86 ? rawScale * 0.985 : rawScale;
      content.style.setProperty("--quote-a4-fit-scale", scale.toFixed(5));
      host.replaceChildren();
      host.remove();
      delete document.body.dataset.quotePrintMeasure;
    };
    const scheduleFit = () => {
      window.requestAnimationFrame(() => fitForPrint());
    };
    const observedContent = quoteFitRef.current;
    let resizeObserver: ResizeObserver | null = null;
    if (observedContent && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleFit);
      resizeObserver.observe(observedContent);
      const observedSheet = observedContent.closest(".a4-sheet");
      if (observedSheet) resizeObserver.observe(observedSheet);
    }
    scheduleFit();
    window.addEventListener("beforeprint", fitForPrint);
    window.addEventListener("afterprint", fitForPrint);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("beforeprint", fitForPrint);
      window.removeEventListener("afterprint", fitForPrint);
    };
  }, []);

  useEffect(() => {
    try {
      const restoreRaw = sessionStorage.getItem(QUOTATION_RESTORE_KEY);
      const activeRevisionRaw = restoreRaw ? null : sessionStorage.getItem(ACTIVE_REVISION_KEY);
      const simulatorStaleStatus = sessionStorage.getItem(SIMULATOR_STALE_STATUS_KEY) ?? "";
      // 履歴からの新しい修正発行は保存済みの条件から始めるため、以前のstale状態を引き継がない。
      if (restoreRaw) sessionStorage.removeItem(SIMULATOR_STALE_STATUS_KEY);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sessionStorageはSSR後にしか読めない意図的な復元処理です。
      setQuoteDraftStale(!restoreRaw && !activeRevisionRaw && Boolean(simulatorStaleStatus));
      setQuoteDraftStaleReason(simulatorStaleStatus);
      setRevisionSimulatorChanged(!restoreRaw && Boolean(activeRevisionRaw) && Boolean(simulatorStaleStatus));
      if (activeRevisionRaw) {
        const active = JSON.parse(activeRevisionRaw) as {
          form?: Partial<QuoteForm>;
          purchaseOrder?: PurchaseOrderSnapshot;
          calculationChecklistSnapshot?: CalculationChecklistSnapshot;
          sourceVersion?: unknown;
          selectedCandidateShortage?: unknown;
          checklistUrl?: unknown;
        };
        const restoredForm = enforceQuoteOwnerDocumentDefaults({
          ...quoteFormDefaults(ownerProfile),
          ...(active.form ?? {}),
        }, ownerProfile);
        if (!Array.isArray(restoredForm.skuNames) || restoredForm.skuNames.length === 0) restoredForm.skuNames = [""];
        if (typeof restoredForm.revisionOf !== "string") restoredForm.revisionOf = "";
        restoredForm.paymentTerms = normalizeQuotePaymentTerms(restoredForm.paymentTerms);
        setForm(restoredForm);
        setPurchaseOrder(active.purchaseOrder ?? null);
        setCalculationChecklistSnapshot(active.calculationChecklistSnapshot ?? null);
        setSourceVersion(typeof active.sourceVersion === "string" ? active.sourceVersion : "");
        setSelectedCandidateShortage(active.selectedCandidateShortage === true);
        setChecklistUrl(typeof active.checklistUrl === "string" ? active.checklistUrl : "");
        setStorageLoaded(true);
        return;
      }

      if (restoreRaw) {
        const checklistUrl = sessionStorage.getItem(LAST_CHECKLIST_URL_KEY) ?? "";
        setChecklistUrl(checklistUrl);
        const restored = JSON.parse(restoreRaw) as Partial<QuoteForm> & {
          revisionOf?: unknown;
          resultHash?: unknown;
          calculationRequest?: CalculationInput;
          purchaseOrder?: PurchaseOrderSnapshot;
          purchaseOrderJson?: string;
          calculationChecklistSnapshot?: CalculationChecklistSnapshot;
          selectedCandidateShortage?: boolean;
          gravureMarginBase?: GravureMarginCosts;
          connectedChambers?: number;
          pricingSnapshot?: { id: string; sha256: string; publicProjection: CanonicalPublicProjection; publicProjectionHash?: string };
        };
        const restoredForm = { ...quoteFormDefaults(ownerProfile) };
        (Object.keys(defaultQuote) as (keyof QuoteForm)[]).forEach((key) => {
          const value = restored[key];
          if (typeof value === "string" && typeof restoredForm[key] === "string") restoredForm[key] = value as never;
        });
        if (Array.isArray(restored.skuNames) && restored.skuNames.every((name) => typeof name === "string")) {
          restoredForm.skuNames = restored.skuNames as string[];
        }
        if (typeof restored.revisionOf === "string") restoredForm.revisionOf = restored.revisionOf;
        restoredForm.quotationNumber = restoredForm.quotationNumber || initialQuotationNumber;
        restoredForm.paymentTerms = normalizeQuotePaymentTerms(restoredForm.paymentTerms);
        restoredForm.calculationRequestJson = restored.calculationRequest
          ? JSON.stringify(restored.calculationRequest)
          : "";
        if (restored.pricingSnapshot?.publicProjection && restored.pricingSnapshot.publicProjectionHash) {
          const { publicProjection, publicProjectionHash, ...reference } = restored.pricingSnapshot;
          restoredForm.pricingSnapshotJson = JSON.stringify({ ...reference, publicProjection: { ...publicProjection, publicProjectionHash } });
        }
        const processingCostTotal = parseDecimal(restored.gravureMarginBase?.processingCostTotal);
        const filmCostTotal = parseDecimal(restored.gravureMarginBase?.filmCostTotal);
        if (processingCostTotal?.gte(0) && filmCostTotal?.gte(0)) {
          const connectedChambers = restored.connectedChambers;
          restoredForm.savedGravureMarginBase = {
            quantity: restoredForm.quantity,
            processingCostTotal: processingCostTotal.toString(),
            filmCostTotal: filmCostTotal.toString(),
            connectedChambers: typeof connectedChambers === "number" && connectedChambers in CONNECTED_FILLING_SURCHARGE
              ? connectedChambers
              : undefined,
          };
          if (restoredForm.pricingSnapshotJson && GRAVURE_SALES_LINE_FIELDS.every(([field]) => parseDecimal(restoredForm[field])?.gte(0))) {
            const lines = Object.fromEntries(GRAVURE_SALES_LINE_FIELDS.map(([field]) => (
              [field, restoredForm[field]]
            ))) as Record<GravureSalesLineField, string>;
            restoredForm.savedGravureMarginBase.sales = { margin: restoredForm.targetMargin, lines };
            // 保存済み販売明細を自動計算の初期値にし、手入力欄から外す。
            for (const [field] of GRAVURE_SALES_LINE_FIELDS) restoredForm[field] = "";
            restoredForm.pricePerPieceDisplay = "";
            restoredForm.subtotalDisplay = "";
            restoredForm.taxDisplay = "";
            restoredForm.grandTotalDisplay = "";
          }
        }
        setForm(restoredForm);
        const restoredChecklistSnapshot = restored.calculationChecklistSnapshot ?? null;
        setCalculationChecklistSnapshot(restoredChecklistSnapshot);
        let parsedPurchaseOrder: PurchaseOrderSnapshot | null = null;
        try {
          const rawPurchaseOrder = restored.purchaseOrderJson ?? (restored.purchaseOrder ? JSON.stringify(restored.purchaseOrder) : "");
          parsedPurchaseOrder = rawPurchaseOrder ? JSON.parse(rawPurchaseOrder) as PurchaseOrderSnapshot : null;
          setPurchaseOrder(parsedPurchaseOrder);
        } catch { setPurchaseOrder(null); }
        setSourceVersion(typeof restored.resultHash === "string" ? restored.resultHash : "");
        setSelectedCandidateShortage(restored.selectedCandidateShortage === true);
        sessionStorage.setItem(ACTIVE_REVISION_KEY, JSON.stringify({
          form: restoredForm,
          purchaseOrder: parsedPurchaseOrder,
          calculationChecklistSnapshot: restoredChecklistSnapshot,
          sourceVersion: typeof restored.resultHash === "string" ? restored.resultHash : "",
          selectedCandidateShortage: restored.selectedCandidateShortage === true,
          checklistUrl,
        }));
        sessionStorage.removeItem(QUOTATION_RESTORE_KEY);
        setStorageLoaded(true);
        return;
      }

      const raw = sessionStorage.getItem(QUOTATION_DRAFT_KEY);
      const draft = parseQuotationDraft(JSON.parse(raw ?? "null"));
      setChecklistUrl(sessionStorage.getItem(LAST_CHECKLIST_URL_KEY) ?? "");
      if (draft) {
        setSelectedCandidateShortage(draft.selectedCandidateShortage === true);
        setForm((old) => ({
          ...old,
          productName: draft.productSummary,
          sizeSummary: draft.sizeSummary,
          quantity: draft.quantity,
          skuNames: draft.skuNamesRaw?.length ? draft.skuNamesRaw : [""],
          customerName: draft.customerName ?? old.customerName,
          customerCode: draft.customerCode ?? old.customerCode,
          customerPostalCode: draft.customerPostalCode ?? old.customerPostalCode,
          customerAddress: draft.customerAddress ?? old.customerAddress,
          customerContact: draft.customerContact ?? old.customerContact,
          customerTelephone: draft.customerTelephone ?? old.customerTelephone,
          customerFax: draft.customerFax ?? old.customerFax,
          customerEmail: draft.customerEmail ?? old.customerEmail,
          customLotCost: draft.customLotCost ?? "0",
          setupCost: draft.setupCost ?? "0",
          setupQuantity: draft.setupQuantity ?? "1",
          customQuantity: draft.customQuantity ?? "1",
          fillingCostPerPiece: draft.fillingCostPerPiece,
          bulkCostPerPiece: draft.bulkCostPerPiece ?? "0",
          bulkUnitDisplay: "",
          bulkAmountDisplay: "",
          setupUnitDisplay: "",
          setupAmountDisplay: "",
          pricingFillingCostPerPiece: draft.pricingFillingCostPerPiece ?? "",
          printingMethod: draft.printingMethod ?? "digital",
          copperPlateCostPerPiece: draft.copperPlateCostPerPiece ?? "0",
          copperPlateCostYen: draft.copperPlateCostYen ?? "0",
          sascheCandidateId: draft.sascheCandidate?.id ?? "",
          sascheCandidatesJson: JSON.stringify(draft.sascheCandidates ?? []),
          sascheOverToleranceReason: draft.sascheOverToleranceReason ?? "",
          copperColorCount: draft.copperColorCount ?? old.copperColorCount,
          orderPatternCount: draft.orderPatternCount ?? "0",
          deliverablePatternLengthM: draft.deliverablePatternLengthM ?? "0",
          recommendedQuantity: draft.recommendedQuantity ?? "",
          filmCostPerPiece: draft.filmCostPerPiece,
          filmMeterPrice: draft.filmMeterPrice,
          filmOrderLengthM: draft.filmOrderLengthM,
          calculationFilmTotal: draft.calculationFilmTotal,
          targetMargin: draft.targetMargin,
          purchaseOrderJson: draft.purchaseOrder ? JSON.stringify(draft.purchaseOrder) : "",
          calculationRequestJson: draft.calculationRequest ? JSON.stringify(draft.calculationRequest) : "",
          digitalFilmPriceApproval: draft.digitalFilmPriceApproval ?? "",
          pricingSnapshotJson: draft.pricingSnapshot ? JSON.stringify(draft.pricingSnapshot) : "",
        }));
        setPurchaseOrder(draft.purchaseOrder ?? null);
        setCalculationChecklistSnapshot(draft.calculationChecklistSnapshot ?? null);
        setSourceVersion(draft.resultHash);
      }
    } catch {
      // 편집 값은 유지하고 기본 견적서를 표시한다.
    }

    const now = new Date();
    const valid = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    setForm((old) => ({
      ...old,
      issueDate: old.issueDate || isoDate(now),
      validUntil: old.validUntil || isoDate(valid),
      quotationNumber: old.quotationNumber || initialQuotationNumber
        || `${quotationOwnerPrefix}${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-001`,
    }));
    setStorageLoaded(true);
  }, [initialQuotationNumber, ownerProfile, ownerDomain, quotationOwnerPrefix]);

  const update = <K extends keyof QuoteForm>(key: K, value: QuoteForm[K]) =>
    setForm((old) => ({ ...old, [key]: value }));

  const saveToHistory = async (): Promise<string | false> => {
    if (unresolvedQuoteOwner) {
      setSaveError("unresolved_quote_owner");
      return false;
    }
    if (issuanceInFlightRef.current) return false;
    if (digitalDraftNeedsRecalculation || recalculatingPrices) return false;
    if (!totals) return false;
    if (!shownTotals) return false;
    if (!issueReady) {
      setSaveError(`発行に必要な情報が不足しています：${missingIssueFields.join("・")}`);
      return false;
    }
    // 원가 이하 판매는 막지 않고 한 번 더 확인만 받는다.
    if (salePanel?.hasNoProfit && !window.confirm("原価を下回っています。このまま発行しますか？")) return false;
    setSaving(true);
    setSaveError("");
    setSavedAt("");
    setIssueSuccessMessage("");
    // A new attempt invalidates the previous success immediately. If this
    // issuance fails, the old canonical PDF must not be downloadable as the
    // record produced by the failed attempt.
    setSavedRecordId(null);
    setSavedQuotationNumber("");
    setChecklistUrl("");
    sessionStorage.removeItem(LAST_CHECKLIST_URL_KEY);
    issuanceInFlightRef.current = true;
    try {
      const savedPurchaseOrder = purchaseOrder
        ? {
          ...purchaseOrder,
          filmComposition: form.filmComposition || purchaseOrder.filmComposition,
          printingMethod: form.printingMethod === "gravure" ? "gravure" : "digital",
          pouchQuantity: form.quantity,
          skuOrderDetails: purchaseOrder.skuOrderDetails.map((sku, index) => ({
            ...sku,
            name: form.skuNames[index]?.trim() || sku.name,
          })),
          customMold: D(form.customLotCost).gt(0)
            ? { quantity: form.customQuantity, costYen: form.customLotCost }
            : undefined,
        }
        : purchaseOrder;
      const customQuantity = D(form.customQuantity || "1");
      const storedCopperCostTotal = parseDecimal(form.copperPlateCostYen);
      const copperCostUnitAudit = storedCopperCostTotal && totals.quantity.gt(0)
        ? storedCopperCostTotal.div(totals.quantity)
        : D(form.copperPlateCostPerPiece);
      const customCostUnitAudit = totals.quantity.gt(0)
        ? D(form.customLotCost).div(totals.quantity)
        : D(0);
      const setupQuantity = D(form.setupQuantity || "1");
      const setupCostUnitAudit = totals.quantity.gt(0)
        ? D(form.setupCost || "0").times(setupQuantity).div(totals.quantity)
        : D(0);
      const costUnit = D(form.fillingCostPerPiece)
        .plus(D(form.bulkCostPerPiece || "0"))
        .plus(setupCostUnitAudit)
        .plus(form.filmCostPerPiece)
        .plus(copperCostUnitAudit)
        .plus(customCostUnitAudit);
      const sellingUnit = totals.quantity.gt(0)
        ? D(shownTotals.subtotal).div(totals.quantity)
        : D(shownTotals.pricePerPiece);
      const profitUnit = sellingUnit.minus(costUnit);
      const profitMargin = sellingUnit.gt(0) ? profitUnit.div(sellingUnit) : D(0);
      const markupRate = costUnit.gt(0) ? profitUnit.div(costUnit) : D(0);
      const targetMargin = D(form.targetMargin);
      const profitAudit = {
        basis: "displayed-subtotal",
        printingMethod: form.printingMethod,
        quantity: form.quantity,
        fillingCostPerPiece: form.fillingCostPerPiece,
        filmCostPerPiece: form.filmCostPerPiece,
        copperPlateCostPerPiece: form.copperPlateCostPerPiece,
        customLotCost: form.customLotCost,
        setupCost: form.setupCost,
        setupQuantity: form.setupQuantity,
        totalCostPerPiece: costUnit.toString(),
        proposedPricePerPiece: sellingUnit.toString(),
        linePricePerPiece: shownTotals.pricePerPiece.toString(),
        adjustment: shownTotals.adjustment === "-" ? "0" : shownTotals.adjustment.toString(),
        profitPerPiece: profitUnit.toString(),
        profitMarginRate: profitMargin.toString(),
        profitMarginPercent: profitMargin.times(100).toString(),
        markupRate: markupRate.toString(),
        targetMarginRate: targetMargin.toString(),
        targetMarginPercent: targetMargin.times(100).toString(),
        copperTargetMarginRate: COPPER_TARGET_MARGIN_RATE.toString(),
        totalRevenue: sellingUnit.times(totals.quantity).toString(),
        totalProfit: profitUnit.times(totals.quantity).toString(),
        recordedAt: new Date().toISOString(),
      };
      const pdfBlob = await generateQuotationPdfFromPreview().catch((error: unknown) => {
        console.error("[quotation-pdf] PDF generation failed", error);
        throw error instanceof QuotationPdfError ? error : new QuotationPdfError("見積書のA4 PDFを作成できませんでした。もう一度お試しください。");
      });

      const salesDisplay = digitalSalesDisplay(shownTotals);
      const salesTotals = {
        pricePerPiece: shownTotals.pricePerPiece,
        subtotal: shownTotals.subtotal,
        tax: shownTotals.tax,
        grandTotal: shownTotals.grandTotal,
      };
      let digitalSalePriceApproval: string | undefined;
      const automaticSale = salePriceApprovalAccess && form.printingMethod === "digital" && sourceVersion
        ? automaticDigitalSale()
        : null;
      if (automaticSale && mismatchedDigitalSalesDisplay(salesDisplay, automaticSale).length > 0) {
        const response = await fetch("/api/quotations/sale-price-approval", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            quotationNumber: form.quotationNumber,
            revisionOf: form.revisionOf || undefined,
            validUntil: form.validUntil,
            resultHash: sourceVersion,
            quantity: form.quantity,
            filmOrderLengthM: form.filmOrderLengthM,
            bulkUsageMl: totals.bulkUsage.toString(),
            targetMargin: form.targetMargin,
            taxRatePercent: form.taxRatePercent,
            ...salesTotals,
            payload: salesDisplay,
          }),
        });
        const approvalPayload = await response.json() as { approval?: unknown; message?: unknown };
        if (!response.ok || typeof approvalPayload.approval !== "string") {
          throw new Error(typeof approvalPayload.message === "string"
            ? approvalPayload.message
            : "販売明細・端数調整と合計金額を確認し、もう一度発行してください。販売金額の承認署名を取得できませんでした。");
        }
        digitalSalePriceApproval = approvalPayload.approval;
      }
      const issuancePayload = {
          ...form,
          deliveryDate: deliveryDateForQuote,
          revisionOf: form.revisionOf || undefined,
          status: "draft",
          productName: displayProductName(),
          filmCostPerPiece: D(form.filmCostPerPiece).plus(form.copperPlateCostPerPiece).toString(),
          ...salesTotals,
          calculationVersion: sourceVersion ? "simulator-linked" : "manual-entry",
          resultHash: sourceVersion,
          payload: {
            ...form,
            ownerDomain,
            sampleBulkRequired,
            sampleBulkConfirmation: {
              required: sampleBulkRequired,
              status: "pending",
            },
            // 見積書に実際に表示された値を履歴用スナップショットとして固定する。
            // 自動計算値はform上は空欄のため、表示用に確定した値を上書きする。
            ...salesDisplay,
            sascheCandidate: calculationChecklistSnapshot?.sascheCandidate,
            sascheCandidates: calculationChecklistSnapshot?.sascheCandidates,
            calculationRequest: form.calculationRequestJson
              ? JSON.parse(form.calculationRequestJson) as CalculationInput
              : undefined,
            digitalFilmPriceApproval: form.digitalFilmPriceApproval || undefined,
            digitalSalePriceApproval,
            pricingSnapshot: form.pricingSnapshotJson ? JSON.parse(form.pricingSnapshotJson) : undefined,
            purchaseOrder: savedPurchaseOrder,
            calculationChecklistSnapshot: calculationChecklistSnapshot,
            footerContact: issuerContact,
            resultHash: sourceVersion,
            profitAudit,
          },
      };
      const formData = new FormData();
      formData.append("payload", JSON.stringify(issuancePayload));
      formData.append("pdf", pdfBlob, buildQuotationPdfFileName({
        issueDate: form.issueDate,
        productName: displayProductName(),
        customerName: form.customerName,
      }));
      const response = await fetch("/api/quotations", {
        method: "POST",
        body: formData,
      });
      const payload = await response.json() as {
        error?: string;
        message?: string;
        record?: {
          id?: number | string;
          quotationNumber?: unknown;
          payload?: { filmQuotation?: { quotationNumber?: unknown } };
        };
        created?: boolean;
      };
      if (!response.ok) {
        if (form.printingMethod === "digital" && sourceVersion && (payload.error === "digital_film_prices_changed"
          || payload.error === "calculation_provenance_invalid")) {
          setDigitalRecalculationRequired(true);
          setPricesRecalculated(false);
        }
        throw new Error(payload.message ?? (payload.error === "calculation_provenance_invalid" && form.printingMethod === "digital"
          ? "この下書きの計算条件を確認できません。発行するには再計算してください。"
          : payload.error) ?? "save_failed");
      }
      const savedRecord = payload.record;
      const quotationId = Number(savedRecord?.id);
      const quotationNumber = typeof savedRecord?.quotationNumber === "string"
        ? savedRecord.quotationNumber
        : "";
      if (
        !savedRecord
        || !Number.isInteger(quotationId)
        || quotationId <= 0
        || !quotationNumber
      ) {
        throw new Error("invalid_quotation_save_response");
      }
      const checklistUrl = `/checklists/${quotationId}`;
      sessionStorage.removeItem(ACTIVE_REVISION_KEY);
      setSavedRecordId(quotationId);
      setSavedQuotationNumber(quotationNumber);
      setChecklistUrl(checklistUrl);
      sessionStorage.setItem(LAST_CHECKLIST_URL_KEY, checklistUrl);
      setSavedAt(new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }));
      const filmQuoteNum = savedRecord.payload?.filmQuotation?.quotationNumber;
      setIssueSuccessMessage(
        `見積書を発行しました（${form.quotationNumber || quotationNumber}）` +
        (filmQuoteNum ? `。フィルム見積書 ${filmQuoteNum} も自動発行されました。` : "。") +
        " 履歴からPDF出力・メール作成ができます。"
      );
      return checklistUrl;
    } catch (error: unknown) {
      setSaveError(error instanceof Error && error.message
        ? error.message
        : "見積書を発行できませんでした。もう一度お試しください。");
      return false;
    } finally {
      issuanceInFlightRef.current = false;
      setSaving(false);
    }
  };

  const openChecklist = async () => {
    if (!valid || unresolvedQuoteOwner || checklistOpening) return;
    setChecklistOpening(true);
    const url = await saveToHistory();
    setChecklistOpening(false);
    if (url) window.location.assign(url);
  };

  const printPdf = async () => {
    if (unresolvedQuoteOwner) {
      setSaveError("unresolved_quote_owner");
      return;
    }
    if (pdfDownloadInFlightRef.current) return;
    if (savedRecordId === null) {
      setSaveError("PDFは発行後に保存されます。先に「見積書を発行」してください。");
      return;
    }
    pdfDownloadInFlightRef.current = true;
    setPdfDownloading(true);
    setSaveError("");
    try {
      const storedPdf = await getStoredQuotationPdf(
        savedRecordId,
        buildQuotationPdfFileName({
          issueDate: form.issueDate,
          productName: displayProductName(),
          customerName: form.customerName,
        }),
      );
      downloadPdfBlob(storedPdf.blob, storedPdf.fileName);
    } catch (error) {
      setSaveError(error instanceof QuotationPdfError
        ? error.message
        : "発行済みPDFを取得できませんでした。もう一度お試しください。");
    } finally {
      pdfDownloadInFlightRef.current = false;
      setPdfDownloading(false);
    }
  };

  const parsedQuantity = parseDecimal(form.quantity);
  const parsedTargetMargin = parseDecimal(form.targetMargin);
  const parsedTaxRatePercent = parseDecimal(form.taxRatePercent);
  const parsedFillingCost = parseDecimal(form.fillingCostPerPiece);
  // 시뮬레이터 연결 견적은 1연 기준 충전 원가 × 연결 가산률을 가격 기준으로 사용.
  const parsedPricingFillingCost = parseDecimal(form.pricingFillingCostPerPiece) ?? parsedFillingCost;
  // 벌크 원가(지급 시 0＝견적 라인 없음).
  const parsedBulkCost = parseDecimal(form.bulkCostPerPiece) ?? D(0);
  const parsedSetupCost = parseDecimal(form.setupCost) ?? D(0);
  const parsedFilmCost = parseDecimal(form.filmCostPerPiece);
  const parsedCopperCost = parseDecimal(form.copperPlateCostPerPiece);
  const parsedCustomLotCost = parseDecimal(form.customLotCost);
  const issuerTelephoneDigits = telephoneDigits(form.issuerTelephone);
  const contactTelephoneDigits = telephoneDigits(issuerContact.telephone);
  const showIssuerContactTelephone = Boolean(contactTelephoneDigits)
    && (!issuerTelephoneDigits || contactTelephoneDigits !== issuerTelephoneDigits);
  const parsedCustomQuantity = parseDecimal(form.customQuantity);
  const parsedSetupQuantity = parseDecimal(form.setupQuantity);
  const parsedFilmMeterPrice = parseDecimal(form.filmMeterPrice);
  const parsedFilmOrderLength = parseDecimal(form.filmOrderLengthM);
  const gravureFilmCostPerMeter = parseDecimal(calculationChecklistSnapshot?.film?.unitPrice) ?? parsedFilmMeterPrice ?? D(0);

  const invalidCalculationFields: string[] = [];
  if (!parsedQuantity || parsedQuantity.lte(0)) invalidCalculationFields.push("数量");
  if (!parsedTargetMargin || parsedTargetMargin.lte(0) || parsedTargetMargin.gte(1)) invalidCalculationFields.push("目標利益率");
  if (!parsedTaxRatePercent || parsedTaxRatePercent.lt(0)) invalidCalculationFields.push("消費税率");
  if (!parsedFillingCost || parsedFillingCost.lt(0)) invalidCalculationFields.push("充填・加工原価");
  if ((form.pricingFillingCostPerPiece.trim() !== "" && !parseDecimal(form.pricingFillingCostPerPiece))
    || (form.bulkCostPerPiece.trim() !== "" && !parseDecimal(form.bulkCostPerPiece))) invalidCalculationFields.push("連携原価（充填・バルク）");
  if (!parsedSetupCost || parsedSetupCost.lt(0)) invalidCalculationFields.push("セットアップ費用");
  if (parsedSetupCost.gt(0) && (!parsedSetupQuantity || parsedSetupQuantity.lte(0))) invalidCalculationFields.push("セットアップ数");
  if (!parsedFilmCost || parsedFilmCost.lt(0)) invalidCalculationFields.push("フィルム原価");
  if (!parsedFilmMeterPrice || parsedFilmMeterPrice.lt(0)) invalidCalculationFields.push("フィルムm単価");
  if (!parsedFilmOrderLength || parsedFilmOrderLength.lt(0)) invalidCalculationFields.push("フィルム発注長");
  if (!parsedCopperCost || parsedCopperCost.lt(0)) invalidCalculationFields.push("銅版原価");
  if (!parsedCustomLotCost || parsedCustomLotCost.lt(0)) invalidCalculationFields.push("金型費用");
  if (!parsedCustomQuantity || parsedCustomQuantity.lte(0)) invalidCalculationFields.push("金型数");
  const valid = invalidCalculationFields.length === 0;
  // 発行必須: 顧客名・郵便番号・電話番号・住所・メール + 全SKUバルク名。
  const missingIssueFields: string[] = [];
  if (!form.customerName.trim()) missingIssueFields.push("会社名");
  if (!form.customerPostalCode.trim()) missingIssueFields.push("郵便番号");
  if (!form.customerTelephone.trim()) missingIssueFields.push("電話番号");
  if (!form.customerAddress.trim()) missingIssueFields.push("住所");
  const customerEmail = form.customerEmail.trim();
  if (!customerEmail) missingIssueFields.push("メールアドレス");
  else if (!CUSTOMER_EMAIL_PATTERN.test(customerEmail)) missingIssueFields.push("メールアドレス（形式）");
  form.skuNames.forEach((name, index) => {
    if (!name.trim()) missingIssueFields.push(`バルク名（SKU-${index + 1}）`);
  });
  const unresolvedQuoteOwner = ownerDomain === "unresolved" || !ownerProfile;
  const issueReady = valid && missingIssueFields.length === 0 && !unresolvedQuoteOwner;
  const digitalRequest = useMemo(() => {
    if (form.printingMethod !== "digital" || !form.calculationRequestJson) return null;
    try {
      const request: unknown = JSON.parse(form.calculationRequestJson);
      return isCalculationRequest(request) ? request : null;
    } catch {
      return null;
    }
  }, [form.calculationRequestJson, form.printingMethod]);
  const missingDigitalChecklist = Boolean(form.revisionOf && !calculationChecklistSnapshot);
  const digitalDraftNeedsRecalculation = form.printingMethod === "digital" && Boolean(sourceVersion)
    && (digitalRecalculationRequired || !digitalRequest || !calculationChecklistSnapshot
      || (!form.revisionOf && !digitalRequest.parameters?.filmUnitPrices));
  const linkedQuoteActionsDisabled = !valid || unresolvedQuoteOwner || saving || quoteDraftStale || recalculatingPrices;
  const issueButtonDisabled = !issueReady || saving || quoteDraftStale || digitalDraftNeedsRecalculation || recalculatingPrices;
  const isGravureQuote = form.printingMethod === "gravure"
    || /"printingMode"?|"printingMethod"\s*:\s*"gravure"/.test(form.calculationRequestJson);
  const hasGravurePricingSnapshot = form.printingMethod === "gravure" && Boolean(form.pricingSnapshotJson);
  const gravureRevision = hasGravurePricingSnapshot && Boolean(form.revisionOf);
  const savedGravureBase = hasGravurePricingSnapshot && form.savedGravureMarginBase?.quantity === form.quantity
    ? form.savedGravureMarginBase : null;
  const savedSales = savedGravureBase?.sales?.margin === form.targetMargin ? savedGravureBase.sales.lines : null;
  const savedLine = (field: GravureSalesLineField) => parseDecimal(savedSales?.[field]);
  const deliveryDateForQuote = isGravureQuote
    ? GRAVURE_DELIVERY_DATE
    : form.deliveryDate || DIGITAL_DELIVERY_DATE;

  const calculateTotals = (quantities: Pick<QuoteForm, "copperColorCount" | "customQuantity" | "setupQuantity">) => {
    const customQuantity = parseDecimal(quantities.customQuantity);
    const setupCount = parseDecimal(quantities.setupQuantity);
    if (!valid || !parsedQuantity || !parsedTargetMargin || !parsedTaxRatePercent || !parsedFillingCost || !parsedFilmCost || !parsedCopperCost || !parsedCustomLotCost || !customQuantity || !parsedFilmMeterPrice || !parsedFilmOrderLength) return null;
    const quantity = parsedQuantity;
    const margin = parsedTargetMargin;
    const taxRate = parsedTaxRatePercent.div(100);
    // グラビアは ①+②+③ の原価合計に目標利益率を適用する（シミュレーター・サーバーと同じ配分関数）。
    const gravureAllocation = form.printingMethod === "gravure" ? (() => {
      const variableProcessing = parseDecimal(calculationChecklistSnapshot?.variableProcessingTotal);
      const fixedLotCost = parseDecimal(calculationChecklistSnapshot?.fixedLotCost);
      const processingCostTotal = parseDecimal(savedGravureBase?.processingCostTotal)
        ?? (variableProcessing && fixedLotCost
          ? variableProcessing.plus(fixedLotCost)
          : (parsedPricingFillingCost ?? parsedFillingCost).times(quantity));
      const filmCostTotal = parseDecimal(savedGravureBase?.filmCostTotal)
        ?? parseDecimal(calculationChecklistSnapshot?.film?.filmTotal)
        ?? (parseDecimal(form.calculationFilmTotal)?.gt(0) ? D(form.calculationFilmTotal) : parsedFilmCost.times(quantity));
      const connectedChambers = savedGravureBase?.connectedChambers ?? calculationChecklistSnapshot?.connectedChambers
        ?? Number(form.sizeSummary.match(/([1-4])連/)?.[1] ?? 1);
      return allocateGravureSales({
        quantity,
        margin,
        processingCostTotal,
        connectedSurchargeRate: D(CONNECTED_FILLING_SURCHARGE[connectedChambers as 1 | 2 | 3 | 4] ?? "0"),
        filmCostTotal,
        filmOrderLength: parsedFilmOrderLength,
        filmCostPerMeter: gravureFilmCostPerMeter,
      });
    })() : null;
    const fillingSellingUnit = gravureAllocation
      ? gravureAllocation.processingCostTotal.div(quantity).div(D(1).minus(margin)).times(D(1).plus(gravureAllocation.connectedSurchargeRate))
      : (parsedPricingFillingCost ?? parsedFillingCost).div(D(1).minus(parsedTargetMargin ?? D(0)));
    const bulkUsage = parseDecimal(calculationChecklistSnapshot?.bulkUsageMl ?? "0") ?? D(0);
    const bulkSellingTotal = parsedBulkCost.times(quantity).times(BULK_SELLING_MARKUP);
    const bulkSellingUnit = bulkUsage.gt(0) ? bulkSellingTotal.div(bulkUsage) : D(0);
    const copperColorCountRaw = parseDecimal(quantities.copperColorCount) ?? D(form.printingMethod === "digital" ? 0 : 1);
    const copperQuote = calculateCopperQuotation({
      copperPlateCostYen: parseDecimal(form.copperPlateCostYen) ?? parsedCopperCost.times(quantity),
      copperColorCount: copperColorCountRaw,
      quantity,
    });
    const copperSellingUnit = copperQuote?.copperSellingUnit ?? D(0);
    const filmSellingUnit = gravureAllocation
      ? gravureAllocation.filmCostTotal.div(quantity).div(D(1).minus(margin))
      : parsedFilmCost.div(D(1).minus(parsedTargetMargin ?? D(0)));
    const customSaleTotal = calculateCustomQuotationTotal(parsedCustomLotCost);
    const customSellingUnit = customQuantity.gt(0) ? customSaleTotal.div(customQuantity) : D(0);
    const customSalePerPiece = customSaleTotal.div(quantity);
    const setupQuantity = setupCount?.gt(0) ? setupCount : D(1);
    const setupSaleTotal = parsedSetupCost
      .times(setupQuantity)
      .div(D(1).minus(margin))
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const setupSellingUnit = setupQuantity.gt(0) ? setupSaleTotal.div(setupQuantity) : D(0);
    const setupSalePerPiece = setupSaleTotal.div(quantity);
    const filmMeterDisplayUnit = parsedFilmMeterPrice;
    // 充填・加工の残額配分対象には、別ラインのバルク売上を含めない。
    // カスタムは独立固定金額ラインのため、充填・フィルムの目標配分から除外する。
    const allocationPricePerPiece = fillingSellingUnit.plus(copperSellingUnit).plus(filmSellingUnit);
    // 独立ライン（バルク／セットアップ／カスタム）も総費用込単価に含める。
    // 充填・フィルムの残額配分対象からは除外する。
    const pricePerPiece = allocationPricePerPiece
      .plus(setupSalePerPiece)
      .plus(bulkSellingTotal.div(quantity))
      .plus(customSalePerPiece);
    const subtotalBeforeAdjustment = pricePerPiece.times(quantity);
    const subtotal = subtotalBeforeAdjustment.floor();
    const roundingAdjustment = subtotal.minus(subtotalBeforeAdjustment);
    const tax = subtotal.times(taxRate).toDecimalPlaces(0);
    return {
      quantity,
      gravureAllocation,
      fillingSellingUnit,
      copperSellingUnit,
      filmSellingUnit,
      customSalePerPiece,
      customUnit: customSellingUnit,
      customSaleTotal,
      setupCost: parsedSetupCost,
      setupQuantity,
      setupSellingUnit,
      setupSaleTotal,
      filmMeterDisplayUnit,
      filmOrderLength: parsedFilmOrderLength,
      roundingAdjustment,
      pricePerPiece,
      fillingAmount: fillingSellingUnit.times(quantity),
      bulkUsage,
      bulkSellingTotal,
      bulkSellingUnit,
      copperAmount: copperQuote?.copperAmount ?? D(0),
      copperColorUnit: copperQuote?.copperColorUnit ?? D(0),
      subtotal,
      tax,
      taxRate,
      grandTotal: subtotal.plus(tax),
    };
  };

  const calculateShownTotals = (form: QuoteForm, totals: ReturnType<typeof calculateTotals>) => {
    if (!totals) return null;
    // 見積単価（充填・加工／フィルムm単価）は小数第1位で切り上げる。
    const roundUnit = (value: typeof totals.pricePerPiece) => value.toDecimalPlaces(1, Decimal.ROUND_UP);
    const totalPriceInput = parseDecimal(form.pricePerPieceDisplay) ?? totals.pricePerPiece;
    const bulkUnit = parseDecimal(form.bulkUnitDisplay) ?? savedLine("bulkUnitDisplay") ?? roundUnit(totals.bulkSellingUnit);
    const bulkAmount = parseDecimal(form.bulkAmountDisplay) ?? savedLine("bulkAmountDisplay") ?? totals.bulkSellingTotal;
    const setupUnit = parseDecimal(form.setupUnitDisplay) ?? savedLine("setupUnitDisplay") ?? totals.setupSellingUnit;
    const setupAmount = parseDecimal(form.setupAmountDisplay) ?? savedLine("setupAmountDisplay") ?? totals.setupSaleTotal;
    const targetTotal = Decimal.max(
      totalPriceInput.times(totals.quantity)
        .minus(bulkAmount)
        .minus(setupAmount)
        .minus(totals.customSaleTotal),
      0,
    );
    const parsedCopperColorCount = parseDecimal(form.copperColorCount);
    const enteredCopperColorCount = parsedCopperColorCount && parsedCopperColorCount.gte(0)
      ? parsedCopperColorCount
      : purchaseOrder?.colorCount && purchaseOrder.colorCount > 0
        ? D(purchaseOrder.colorCount)
        : D(1);
    const automaticCopperColorUnit = totals.copperColorUnit ?? D(0);
    const copperColorUnit = parseDecimal(form.copperUnitDisplay) ?? savedLine("copperUnitDisplay") ?? automaticCopperColorUnit;
    const copperAmount = parseDecimal(form.copperAmountDisplay) ?? copperColorUnit.times(enteredCopperColorCount);
    // 旧版の履歴で銅版費が0円の場合も、デジタル印刷の銅版数量は0色とする。
    const copperColorCount = form.printingMethod === "digital" && copperColorUnit.isZero() && copperAmount.isZero()
      ? D(0) : enteredCopperColorCount;
    const copperUnit = totals.quantity.gt(0) ? copperAmount.div(totals.quantity) : D(0);
    const customQuantity = parseDecimal(form.customQuantity) ?? D(1);
    const customUnit = totals.customUnit;

    const isGravure = form.printingMethod === "gravure";
    let fillingUnit: Decimal;
    let filmMeterUnit: Decimal;
    const gravureAutomatic = isGravure && totals.gravureAllocation
      && !parseDecimal(form.filmUnitDisplay)
      && !parseDecimal(form.fillingUnitDisplay)
      && !parseDecimal(form.pricePerPieceDisplay);
    if (gravureAutomatic && totals.gravureAllocation) {
      filmMeterUnit = savedLine("filmUnitDisplay") ?? totals.gravureAllocation.filmMeterUnit;
      fillingUnit = savedLine("fillingUnitDisplay") ?? totals.gravureAllocation.fillingUnit;
    } else if (isGravure) {
      // 手入力時: グラビアの客提示フィルムm単価は基本100〜200円の帯に制限する。
      // ただしマスター原価が200円/mを超える場合は原価未満にしない。
      const provisionalFillingAmount = totals.fillingSellingUnit.times(totals.quantity);
      const residualFilmAmount = Decimal.max(
        targetTotal.minus(provisionalFillingAmount).minus(copperAmount),
        0,
      );
      const residualMeterUnit = totals.filmOrderLength.gt(0)
        ? residualFilmAmount.div(totals.filmOrderLength)
        : D(0);
      const requestedGravureFilmMeterUnit = parseDecimal(form.filmUnitDisplay);
      filmMeterUnit = requestedGravureFilmMeterUnit
        ? clampGravureFilmMeterUnit(requestedGravureFilmMeterUnit, gravureFilmCostPerMeter)
        : roundUnit(clampGravureFilmMeterUnit(residualMeterUnit, gravureFilmCostPerMeter));
      const bandedFilmAmount = roundQuotationFilmAmount(filmMeterUnit, totals.filmOrderLength);
      fillingUnit = parseDecimal(form.fillingUnitDisplay)
        ?? (totals.quantity.gt(0)
          ? roundUnit(Decimal.max(targetTotal.minus(bandedFilmAmount).minus(copperAmount), 0).div(totals.quantity))
          : D(0));
    } else {
      // 수동 m단가는 클램프하지 않는다(범위 밖은 기존 승인 흐름으로 처리). 화면 값 = 전송 값.
      filmMeterUnit = parseDecimal(form.filmUnitDisplay)
        ?? recommendedFilmMeterUnit(form.filmOrderLengthM);
      // 充填 잔차는 자동 배분 기준(totals.pricePerPiece)에서 계산한다.
      // 판매가 패널의 단가(pricePerPieceDisplay)는 절대 되먹이지 않는다(H1).
      const allocationTargetTotal = totals.pricePerPiece.times(totals.quantity)
        .minus(bulkAmount).minus(setupAmount).minus(totals.customSaleTotal);
      const residualFilmAmount = roundQuotationFilmAmount(filmMeterUnit, totals.filmOrderLength);
      fillingUnit = parseDecimal(form.fillingUnitDisplay)
        ?? (totals.quantity.gt(0)
          ? roundUnit(Decimal.max(
            allocationTargetTotal.minus(residualFilmAmount).minus(copperAmount),
            0,
          ).div(totals.quantity))
          : D(0));
    }
    // フィルム金額は円単位で確定する（円未満は四捨五入）。m単価は小数第1位の切り上げ値を表示する。
    const filmAmount = (gravureAutomatic ? savedLine("filmAmountDisplay") : null)
      ?? roundQuotationFilmAmount(filmMeterUnit, totals.filmOrderLength);
    const bulkUnitFinal = bulkUnit;
    const bulkAmountFinal = bulkAmount;
    const fillingAmount = parseDecimal(form.fillingAmountDisplay)
      ?? (gravureAutomatic ? savedLine("fillingAmountDisplay") : null)
      ?? fillingUnit.times(totals.quantity);
    const customAmount = totals.customSaleTotal;
    const setupAmountFinal = setupAmount;
    const filmPouchUnit = totals.quantity.gt(0) ? filmAmount.div(totals.quantity) : D(0);
    const lineTotal = quotationLineTotal({ fillingAmount, bulkAmount, setupAmount, filmAmount, copperAmount, customAmount });
    // パウチ本体単価は充填・加工＋フィルムのみ。バルク／セットアップ／金型／銅版は独立ライン。
    const pouchLineTotal = fillingAmount.plus(filmAmount);
    const pouchPricePerPiece = totals.quantity.gt(0)
      ? pouchLineTotal.div(totals.quantity)
      : D(0);
    // 소계 고정(판매가 패널·소계 편집) 시 단순조정은 「소계 − 확정 줄 합」으로 파생된다.
    // 사용자가 단순조정 셀을 직접 친 경우에는 그 값이 우선한다.
    const frozenSubtotal = parseDecimal(form.subtotalDisplay);
    const manualAdjustment = form.adjustmentDisplay.trim() === ""
      ? null
      : form.adjustmentDisplay === "-" ? D(0) : parseDecimal(form.adjustmentDisplay);
    const derivedAdjustment = frozenSubtotal ? frozenSubtotal.minus(lineTotal) : D(0);
    const adjustmentAmount = manualAdjustment ?? derivedAdjustment;
    const adjustment = manualAdjustment !== null
      ? form.adjustmentDisplay
      : frozenSubtotal
        ? (derivedAdjustment.eq(0) ? "-" : derivedAdjustment.toString())
        : "-";
    const subtotal = frozenSubtotal ?? lineTotal.plus(adjustmentAmount);
    const tax = parseDecimal(form.taxDisplay) ?? quotationSalesTax(subtotal, totals.taxRate);
    const grandTotal = parseDecimal(form.grandTotalDisplay) ?? subtotal.plus(tax);
    // 저장 단가는 패널·견적서에 보이는 실제 청구 단가(소계 ÷ 수량)와 일치시킨다.
    const allInPricePerPiece = totals.quantity.gt(0)
      ? subtotal.div(totals.quantity)
      : D(0);

    return {
      pricePerPiece: allInPricePerPiece.toString(),
      pouchPricePerPiece: pouchPricePerPiece.toString(),
      fillingUnit: fillingUnit.toString(),
      fillingAmount: fillingAmount.toString(),
      bulkUnit: bulkUnitFinal.toString(),
      bulkAmount: bulkAmountFinal.toString(),
      setupUnit: setupUnit.toString(),
      setupAmount: setupAmountFinal.toString(),
      setupQuantity: parseDecimal(form.setupQuantity)?.toString() ?? totals.setupQuantity.toString(),
      copperUnit: copperUnit.toString(),
      copperAmount: copperAmount.toString(),
      copperColorCount: copperColorCount.toString(),
      copperColorUnit: copperColorUnit.toString(),
      customUnit: customUnit.toString(),
      customAmount: customAmount.toString(),
      customQuantity: customQuantity.toString(),
      filmUnit: filmMeterUnit.toString(),
      filmPouchUnit: filmPouchUnit.toString(),
      filmAmount: filmAmount.toString(),
      filmOrderLength: totals.filmOrderLength.toString(),
      adjustment,
      subtotal: subtotal.toString(),
      tax: tax.toString(),
      grandTotal: grandTotal.toString(),
    };
  };
  const totals = calculateTotals(form);
  const shownTotals = calculateShownTotals(form, totals);
  // 세금을 설정 세율의 계산과 다르게 손으로 넣으면 발행 전에 이유를 보여 준다(낮음2: 금액 규칙은 그대로).
  const manualTaxValue = parseDecimal(form.taxDisplay);
  const taxRateMismatch = Boolean(shownTotals && totals && manualTaxValue !== null
    && !manualTaxValue.eq(quotationSalesTax(D(shownTotals.subtotal), totals.taxRate)));

  const automaticDigitalSale = () => {
    // 履歴の保存済み表示値も、自動計算値と一致すれば承認は不要。
    const automaticForm = {
      ...form,
      ...automaticPriceDisplay,
      setupQuantity: calculationChecklistSnapshot?.setupQuantity ?? "1",
      customQuantity: "1",
      copperColorCount: "0",
    };
    const automatic = calculateShownTotals(automaticForm, calculateTotals(automaticForm));
    return automatic ? digitalSalesDisplay(automatic) : null;
  };

  // M-1: グラビア（価格スナップショット付き）はサーバーが自動計算値と照合する。
  // 手入力で単価・金額を変えた場合は発行前に知らせ、自動計算へ戻せるようにする。
  const gravureMargin = totals?.gravureAllocation ?? null;
  const gravureEditedFields = (() => {
    if (!gravureMargin || !shownTotals || !hasGravurePricingSnapshot) return [];
    const expectedFillingAmount = savedLine("fillingAmountDisplay") ?? gravureMargin.fillingAmount;
    const expectedFilmAmount = savedLine("filmAmountDisplay") ?? gravureMargin.filmAmount;
    const expectedCopperAmount = savedLine("copperAmountDisplay") ?? totals!.copperAmount;
    const expectedCustomAmount = savedLine("customAmountDisplay") ?? totals!.customSaleTotal;
    const expectedBulkAmount = savedLine("bulkAmountDisplay") ?? totals!.bulkSellingTotal;
    const expectedSetupAmount = savedLine("setupAmountDisplay") ?? totals!.setupSaleTotal;
    const lines = sum([expectedFillingAmount, expectedFilmAmount, expectedCopperAmount, expectedCustomAmount, expectedBulkAmount, expectedSetupAmount]);
    const expected: [string, Decimal, string][] = [
      ["充填・加工単価", savedLine("fillingUnitDisplay") ?? gravureMargin.fillingUnit, shownTotals.fillingUnit],
      ["充填・加工金額", expectedFillingAmount, shownTotals.fillingAmount],
      ["フィルムm単価", savedLine("filmUnitDisplay") ?? gravureMargin.filmMeterUnit, shownTotals.filmUnit],
      ["フィルム金額", expectedFilmAmount, shownTotals.filmAmount],
      ["銅版金額", expectedCopperAmount, shownTotals.copperAmount],
      ["カスタム金額", expectedCustomAmount, shownTotals.customAmount],
      ["バルク金額", expectedBulkAmount, shownTotals.bulkAmount],
      ["セットアップ金額", expectedSetupAmount, shownTotals.setupAmount],
      ["小計", lines, shownTotals.subtotal],
    ];
    const edited = expected.filter(([, value, shown]) => !(parseDecimal(shown)?.eq(value) ?? false)).map(([label]) => label);
    if (shownTotals.adjustment !== "-" && !(parseDecimal(shownTotals.adjustment)?.eq(0) ?? false)) edited.push("端数調整");
    return edited;
  })();
  const gravureIssueBlocked = gravureEditedFields.length > 0;
  const resetToAutomaticPricing = () => applyPatch(automaticPriceDisplay);

  // 판매가 조정 패널: 원가는 견적 원가 필드에서 즉시 다시 계산되고,
  // 판매가(개당) 또는 이익률 중 하나를 바꾸면 다른 쪽이 즉시 따라붙는다.
  // 명세 라인은 재배분하지 않고 차액은 단순 조정(端数調整)으로 흡수한다.
  const [panelPriceDraft, setPanelPriceDraft] = useState<string | null>(null);
  const [panelMarginDraft, setPanelMarginDraft] = useState<string | null>(null);
  const salePanel = (() => {
    if (!totals || !shownTotals) return null;
    const quantity = totals.quantity;
    if (!quantity.gt(0)) return null;
    const part = (key: keyof QuoteForm) => (typeof form[key] === "string" ? parseDecimal(form[key] as string) ?? D(0) : D(0));
    const storedCopperCostTotal = parseDecimal(form.copperPlateCostYen);
    const copperCostUnit = storedCopperCostTotal && storedCopperCostTotal.gt(0)
      ? storedCopperCostTotal.div(quantity)
      : part("copperPlateCostPerPiece");
    const setupQuantity = part("setupQuantity");
    const customQuantity = part("customQuantity");
    const costPerPiece = part("fillingCostPerPiece")
      .plus(part("bulkCostPerPiece"))
      .plus(part("setupCost").times(setupQuantity.gt(0) ? setupQuantity : D(1)).div(quantity))
      .plus(part("filmCostPerPiece"))
      .plus(copperCostUnit)
      .plus(part("customLotCost").div(customQuantity.gt(0) ? customQuantity : D(1)));
    const costTotal = costPerPiece.times(quantity);
    const subtotal = D(shownTotals.subtotal);
    const salePricePerPiece = subtotal.div(quantity);
    const profitPerPiece = salePricePerPiece.minus(costPerPiece);
    const profitTotal = subtotal.minus(costTotal);
    const marginPercent = salePricePerPiece.gt(0) ? profitPerPiece.div(salePricePerPiece).times(100) : D(0);
    const plainPanelNumber = (value: Decimal, digits = 2) => value.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP).toString();
    // 「自動値に戻す」で消える表示系上書きが1つでもあれば手動状態として表示する。
    const isManual = MANUAL_DISPLAY_KEYS.some((key) => {
      const value = form[key];
      return typeof value === "string" && value.trim() !== "";
    });
    const hasNoProfit = profitTotal.lte(0) || marginPercent.lte(0);
    return {
      quantity,
      costPerPiece,
      costTotal,
      subtotal,
      salePricePerPiece,
      profitPerPiece,
      profitTotal,
      marginPercent,
      isManual,
      hasNoProfit,
      priceText: plainPanelNumber(salePricePerPiece),
      marginText: plainPanelNumber(marginPercent),
    };
  })();

  const commitPanelPrice = (raw: string) => {
    if (!salePanel) return;
    const price = parseDisplayedNumber(raw);
    if (price === null || price.lt(0)) return;
    const subtotal = price.times(salePanel.quantity).floor();
    applyEditedSubtotal(subtotal);
  };

  const commitPanelMargin = (raw: string) => {
    if (!salePanel) return;
    const margin = parseDisplayedNumber(raw);
    if (margin === null || margin.lt(0) || margin.gte(100)) return;
    const price = salePanel.costPerPiece.div(D(1).minus(margin.div(100)))
      .toDecimalPlaces(1, Decimal.ROUND_UP);
    commitPanelPrice(price.toString());
  };

  // 입력 중에는 친 글자를 그대로 두고, 포커스가 빠질 때(blur/Enter) 확정한다.
  // 판매 단가 확정은 이익률 칸의 남은 초안을 무효화한다(N-H4: 다른 칸 편집 뒤 초안 재점화 금지).
  const commitPanelPriceDraft = () => {
    if (panelPriceDraft === null) return;
    const raw = panelPriceDraft;
    setPanelPriceDraft(null);
    setPanelMarginDraft(null);
    commitPanelPrice(raw);
  };

  // 이익률 입력은 사용자가 친 값을 그대로 유지하고(L3), 확정 시 단가 칸 초안을 무효화한다.
  const commitPanelMarginDraft = () => {
    if (panelMarginDraft === null) return;
    const raw = panelMarginDraft;
    setPanelPriceDraft(null);
    commitPanelMargin(raw);
  };

  // 명세·수량 등 다른 값을 고치면 패널 초안은 오래된 값이므로 버린다(N-H4).
  const invalidatePanelDrafts = () => {
    setPanelPriceDraft(null);
    setPanelMarginDraft(null);
  };

  const resetPanelToAutomatic = () => {
    setPanelPriceDraft(null);
    setPanelMarginDraft(null);
    resetToAutomaticPricing();
  };

  const recalculateCurrentPrices = async () => {
    if ((!digitalRequest && !gravureRevision) || recalculatingPrices || saving) return;
    setRecalculatingPrices(true);
    setPricesRecalculated(false);
    setSaveError("");
    try {
      const { filmUnitPrices: _oldPrices, ...parameters } = digitalRequest?.parameters ?? {};
      const request = digitalRequest ? { ...digitalRequest, parameters } : undefined;
      if (request) {
        // 수량 편집 뒤 재계산은 사용자가 친 수량으로 서버에 보낸다(낮음1: 저장 요청의 옛 수량으로 되돌리지 않음).
        const editedQuantity = D(form.quantity);
        const previousQuantity = D(request.quantity);
        if (editedQuantity.gt(0) && !editedQuantity.eq(previousQuantity)) {
          request.quantity = editedQuantity.toString();
          const skuQuantities = request.spec?.skuQuantities;
          if (Array.isArray(skuQuantities) && skuQuantities.length > 0) {
            const previousTotal = skuQuantities.reduce((acc, q) => acc.plus(q), D(0));
            if (previousTotal.gt(0)) {
              let assigned = D(0);
              const nextSkuQuantities = skuQuantities.map((q, index) => {
                if (index === skuQuantities.length - 1) {
                  const residual = editedQuantity.minus(assigned);
                  return residual.gt(0) ? residual.toString() : "0";
                }
                const share = D(q).times(editedQuantity).div(previousTotal).toDecimalPlaces(0, Decimal.ROUND_DOWN);
                assigned = assigned.plus(share);
                return share.toString();
              });
              // shallow copy 안전: 원본 spec 객체를 훼손하지 않게 새로 만든다.
              request.spec = { ...request.spec, skuQuantities: nextSkuQuantities };
            }
          }
        }
      }
      const response = await fetch("/api/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(gravureRevision ? { revisionOf: form.revisionOf, targetMargin: form.targetMargin } : request),
        signal: AbortSignal.timeout(15_000),
      });
      const { result, calculationRequest, returnedProjection } = await response.json() as {
        result?: CostResult;
        calculationRequest?: CalculationInput;
        returnedProjection?: ReturnedPublicProjection;
      };
      const calculatedRequest = gravureRevision ? calculationRequest : request;
      const pricingSnapshot = returnedProjection ? { ...returnedProjection.pricingSnapshot, publicProjection: returnedProjection } : undefined;
      if (!response.ok || !result || result.printingMethod !== form.printingMethod
        || !calculatedRequest || (gravureRevision && !pricingSnapshot)) throw new Error("recalculation_failed");
      const draft = buildRecalculatedQuotationDraft(result, calculatedRequest, { ...form, selectedCandidateShortage }, pricingSnapshot);
      if (!draft.calculationRequest?.parameters?.filmUnitPrices || !draft.calculationChecklistSnapshot) {
        throw new Error("recalculation_failed");
      }
      const calculatedFields = {
        ...automaticPriceDisplay,
        quantity: draft.quantity,
        fillingCostPerPiece: draft.fillingCostPerPiece,
        pricingFillingCostPerPiece: draft.pricingFillingCostPerPiece ?? "",
        bulkCostPerPiece: draft.bulkCostPerPiece ?? "0",
        customLotCost: draft.customLotCost,
        customQuantity: draft.customQuantity,
        copperColorCount: draft.copperColorCount ?? (form.printingMethod === "digital" ? "0" : "1"),
        setupCost: draft.setupCost ?? "0",
        setupQuantity: draft.setupQuantity ?? "1",
        filmCostPerPiece: draft.filmCostPerPiece,
        filmMeterPrice: draft.filmMeterPrice,
        filmOrderLengthM: draft.filmOrderLengthM,
        calculationFilmTotal: draft.calculationFilmTotal,
        calculationRequestJson: JSON.stringify(draft.calculationRequest),
        purchaseOrderJson: JSON.stringify(draft.purchaseOrder ?? null),
        digitalFilmPriceApproval: "",
        ...(gravureRevision ? {
          pricingSnapshotJson: JSON.stringify(pricingSnapshot),
          copperPlateCostPerPiece: draft.copperPlateCostPerPiece ?? "0",
          copperPlateCostYen: draft.copperPlateCostYen ?? "0",
          sascheCandidateId: draft.sascheCandidate?.id ?? "",
          sascheCandidatesJson: JSON.stringify(draft.sascheCandidates ?? []),
          orderPatternCount: draft.orderPatternCount ?? "0",
          deliverablePatternLengthM: draft.deliverablePatternLengthM ?? "0",
          recommendedQuantity: draft.recommendedQuantity ?? "",
          savedGravureMarginBase: null,
        } : {}),
      };
      const nextPurchaseOrder = draft.purchaseOrder ?? null;
      const nextChecklist = draft.calculationChecklistSnapshot;
      if (form.revisionOf) {
        sessionStorage.setItem(ACTIVE_REVISION_KEY, JSON.stringify({
          form: { ...form, ...calculatedFields },
          purchaseOrder: nextPurchaseOrder,
          calculationChecklistSnapshot: nextChecklist,
          sourceVersion: draft.resultHash,
          selectedCandidateShortage,
          checklistUrl,
        }));
      } else {
        sessionStorage.setItem(QUOTATION_DRAFT_KEY, JSON.stringify(draft));
      }
      sessionStorage.removeItem(SIMULATOR_STALE_STATUS_KEY);
      applyPatch(calculatedFields);
      setPurchaseOrder(nextPurchaseOrder);
      setCalculationChecklistSnapshot(nextChecklist);
      setSourceVersion(draft.resultHash);
      setQuoteDraftStale(false);
      setRevisionSimulatorChanged(false);
      setDigitalRecalculationRequired(false);
      setPricesRecalculated(true);
    } catch {
      setSaveError("再計算できませんでした。もう一度お試しいただくか、シミュレーターから計算し直してください。");
    } finally {
      setRecalculatingPrices(false);
    }
  };

  const selectedSascheCandidate = (calculationChecklistSnapshot?.sascheCandidates ?? [])
    .find((candidate) => candidate.id === form.sascheCandidateId) ?? null;
  const candidateQuantityReductionRatio = selectedSascheCandidate
    ? Number(selectedSascheCandidate.quantityReductionRatio)
    : 0;
  const applyPatch = (patch: Partial<QuoteForm>) => setForm((old) => ({ ...old, ...patch }));

  // 表示系フォーム値は「空欄 = 自動計算値」の規約。空欄でない値はユーザー入力なので、
  // 別の項目を編集しても上書きしない（「自動値で」ボタンで戻すまで保持する）。
  const isManuallySet = (key: keyof QuoteForm) => {
    const value = form[key];
    return typeof value === "string" && value.trim() !== "";
  };

  const moneyDisplay = (value: string, override?: string, autoDigits = 0) => {
    // 価格スナップショット付きの見積は復元後も同じ表示桁数で印刷する。
    if (!hasGravurePricingSnapshot && override !== undefined) {
      const parsed = parseDecimal(override);
      if (parsed) return formatCurrency(parsed.toString(), Math.min(parsed.decimalPlaces() ?? 0, 4));
    }
    return formatCurrency(value, autoDigits);
  };

  const adjustmentMoneyDisplay = (value: string) => value === "-" ? value : moneyDisplay(value, form.adjustmentDisplay);

  const numberDisplay = (value: string, override?: string) => {
    if (override !== undefined && isFiniteNumber(override)) return override.trim();
    return formatNumber(value, 0);
  };

  const bulkDisplayName = (index: number, fallback: string) => (
    form.skuNames[index]?.trim() || fallback || `充填物${index + 1}`
  );
  const displayProductName = () => (
    form.productName.trim()
      || form.skuNames.map((name) => name.trim()).filter(Boolean).join(" / ")
      || calculationChecklistSnapshot?.skus?.map((sku) => sku.name).filter(Boolean).join(" / ")
      || "パウチ製品"
  );
  const bulkSupplyOnly = D(calculationChecklistSnapshot?.bulkUsageMl ?? "0").gt(0)
    && (!shownTotals || !D(shownTotals.bulkAmount).gt(0));
  const liquidTotalText = calculationChecklistSnapshot?.liquids?.length
    ? calculationChecklistSnapshot.liquids.map((liquid) => `${liquid.liquidName} ${formatNumber(liquid.usageMl)}g`).join("／")
    : "";
  const liquidSummaryUnits = calculationChecklistSnapshot?.liquids?.map((liquid) => (
    `${liquid.liquidName} ${formatNumber(liquid.usageMl)}g`
  )) ?? [];
  const skuSummaryUnits = (calculationChecklistSnapshot?.skus?.length ?? 0) <= 5
    ? (calculationChecklistSnapshot?.skus ?? []).map((sku, index) => (
      `${bulkDisplayName(index, sku.name)} ${formatNumber(sku.quantity)}枚`
    ))
    : [];
  const fillingSpecDisplay = calculationChecklistSnapshot
    ? buildFillingSpecDisplay(calculationChecklistSnapshot, bulkDisplayName)
    : null;
  const combineInitialFees = Boolean(shownTotals
    && D(shownTotals.copperAmount).gt(0)
    && D(shownTotals.setupAmount).gt(0)
    && D(shownTotals.customAmount).gt(0));

  const rejectInvalidNumber = (node: HTMLElement, fallback: string) => {
    node.textContent = fallback;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection?.removeAllRanges();
    selection?.addRange(range);
  };

  const selectSascheCandidate = (candidateId: string) => {
    const candidate = (calculationChecklistSnapshot?.sascheCandidates ?? [])
      .find((item) => item.id === candidateId);
    if (!candidate) {
      applyPatch({ sascheCandidateId: candidateId });
      return;
    }
    const currentQuantity = parseDecimal(calculationChecklistSnapshot?.quantity ?? form.quantity);
    const adjustedQuantity = parseDecimal(candidate.adjustedQuantity);
    const quantity = adjustedQuantity && adjustedQuantity.gt(0) ? adjustedQuantity : currentQuantity;
    if (!quantity || !quantity.gt(0) || !currentQuantity || !currentQuantity.gt(0)) return;

    // 充填・加工費は数量により再配賦する。固定ロット・初期投入・試験充填は固定、
    // 変動加工と本体/ロスバルクは数量比例。
    const snapshot = calculationChecklistSnapshot;
    let fillingCostPerPiece = form.fillingCostPerPiece;
    if (snapshot) {
      const variableProcessing = D(snapshot.variableProcessingTotal);
      const fixedLot = D(snapshot.fixedLotCost);
      const bulkUnitPrice = D(snapshot.bulkUnitPrice ?? "0");
      const fixedBulkMl = D(snapshot.bulkInitialChargeMl ?? "0").plus(snapshot.bulkTestFillMl ?? "0");
      const fixedBulkCost = fixedBulkMl.times(bulkUnitPrice);
      const variableBulkCost = Decimal.max(D(snapshot.bulkCost).minus(fixedBulkCost), D(0));
      const quantityRatio = quantity.div(currentQuantity);
      const newProcessingTotal = variableProcessing.times(quantityRatio)
        .plus(fixedLot)
        .plus(variableBulkCost.times(quantityRatio))
        .plus(fixedBulkCost);
      fillingCostPerPiece = newProcessingTotal.div(quantity).toString();
    }

    applyPatch({
      sascheCandidateId: candidate.id,
      sascheOverToleranceReason: "",
      quantity: candidate.adjustedQuantity,
      filmOrderLengthM: candidate.outputLengthM,
      filmMeterPrice: candidate.filmUnitPriceYen,
      filmCostPerPiece: D(candidate.filmTotalYen).div(quantity).toString(),
      copperPlateCostPerPiece: D(candidate.plateTotalYen).div(quantity).toString(),
      copperPlateCostYen: candidate.plateTotalYen,
      copperColorCount: String(candidate.colorCount),
      fillingCostPerPiece,
      fillingUnitDisplay: "",
      bulkUnitDisplay: "",
      bulkAmountDisplay: "",
      setupUnitDisplay: "",
      setupAmountDisplay: "",
      fillingAmountDisplay: "",
      filmUnitDisplay: "",
      filmPouchUnitDisplay: "",
      filmAmountDisplay: "",
      copperUnitDisplay: "",
      copperAmountDisplay: "",
      customUnitDisplay: "",
      customAmountDisplay: "",
      pricePerPieceDisplay: "",
      adjustmentDisplay: "",
      subtotalDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const applyLineTotals = (
    fillingUnit: Decimal,
    filmAmount: Decimal,
    copperAmount: Decimal,
    customAmount: Decimal,
    bulkAmount?: Decimal,
    setupAmount?: Decimal,
    editedKeys: QuoteFormStringKey[] = [],
  ): Decimal | null => {
    const quantity = parseDecimal(form.quantity);
    const customQuantity = parseDecimal(form.customQuantity) ?? D(1);
    const orderLength = parseDecimal(form.filmOrderLengthM);
    const copperColorCount = parseDecimal(form.copperColorCount) ?? D(1);
    if (!quantity || !quantity.gt(0) || !orderLength || !orderLength.gt(0)) return null;
    const fillingAmount = fillingUnit.times(quantity);
    // デジタルの手入力金額はユーザーの値をそのまま尊重する（帯クランプは自動計算値のみ）。
    // グラビアはサーバー検証と同じm単価帯に収める。
    const filmMeterUnit = form.printingMethod === "gravure"
      ? clampGravureFilmMeterUnit(filmAmount.div(orderLength), gravureFilmCostPerMeter)
      : filmAmount.div(orderLength);
    const clampedFilmAmount = roundQuotationFilmAmount(filmMeterUnit, orderLength);
    const displayFilmMeterUnit = orderLength.gt(0) ? clampedFilmAmount.div(orderLength) : filmMeterUnit;
    const filmPouchUnit = clampedFilmAmount.div(quantity);
    const copperUnit = copperAmount.div(quantity);
    const customUnit = customQuantity.gt(0) ? customAmount.div(customQuantity) : D(0);
    const bulkUsage = parseDecimal(calculationChecklistSnapshot?.bulkUsageMl ?? "0") ?? D(0);
    const bulkUnit = bulkUsage.gt(0) ? (bulkAmount ?? D(0)).div(bulkUsage) : D(0);
    const lineTotal = quotationLineTotal({
      fillingAmount, bulkAmount: bulkAmount ?? D(0), setupAmount: setupAmount ?? D(0),
      filmAmount: clampedFilmAmount, copperAmount, customAmount,
    });
    const price = lineTotal.div(quantity);
    const subtotal = lineTotal;
    const tax = quotationSalesTax(subtotal, D(form.taxRatePercent).div(100));
    const recalculated: Partial<Record<QuoteFormStringKey, string>> = {
      pricePerPieceDisplay: price.toString(),
      fillingUnitDisplay: fillingUnit.toString(),
      fillingAmountDisplay: fillingAmount.toString(),
      bulkUnitDisplay: bulkUnit.toString(),
      bulkAmountDisplay: (bulkAmount ?? D(0)).toString(),
      setupUnitDisplay: (parseDecimal(form.setupQuantity) && parseDecimal(form.setupQuantity)!.gt(0) ? (setupAmount ?? D(0)).div(parseDecimal(form.setupQuantity)!) : D(0)).toString(),
      setupAmountDisplay: (setupAmount ?? D(0)).toString(),
      filmUnitDisplay: displayFilmMeterUnit.toString(),
      filmPouchUnitDisplay: filmPouchUnit.toString(),
      filmAmountDisplay: clampedFilmAmount.toString(),
      copperUnitDisplay: copperColorCount.gt(0) ? copperAmount.div(copperColorCount).toString() : copperUnit.toString(),
      copperAmountDisplay: copperAmount.toString(),
      customUnitDisplay: customUnit.toString(),
      customAmountDisplay: customAmount.toString(),
      adjustmentDisplay: "-",
      subtotalDisplay: subtotal.toString(),
      taxDisplay: tax.toString(),
      grandTotalDisplay: subtotal.plus(tax).toString(),
    };
    // 사용자가 편집한 항목(연결 파생 키)만 기록한다. 소계·세금·합계 등 나머지는
    // 표시 계산(shownTotals)이 매번 다시 계산하므로 이후 편집에 즉시 따라 움직인다.
    invalidatePanelDrafts();
    const patch: Partial<Record<QuoteFormStringKey, string>> = {};
    editedKeys.forEach((key) => {
      const next = recalculated[key];
      if (next !== undefined) patch[key] = next;
    });
    applyPatch(patch);
    return subtotal;
  };

  const commitFillingUnit = (raw: string, node: HTMLElement) => {
    const unit = parseDisplayedNumber(raw);
    if (!shownTotals || unit === null || unit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.fillingUnit ?? "0", undefined, 2));
      return;
    }
    applyLineTotals(unit, D(shownTotals.filmAmount), D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), D(shownTotals.setupAmount), ["fillingUnitDisplay", "fillingAmountDisplay"]);
  };

  const commitFillingAmount = (raw: string, node: HTMLElement) => {
    const quantity = parseDecimal(form.quantity);
    const amount = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0) || amount === null || amount.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.fillingAmount ?? "0"));
      return;
    }
    commitFillingUnit(amount.div(quantity).toString(), node);
  };

  const commitBulkUnit = (raw: string, node: HTMLElement) => {
    const bulkUsage = parseDecimal(calculationChecklistSnapshot?.bulkUsageMl ?? "0");
    const unit = parseDisplayedNumber(raw);
    if (!shownTotals || !bulkUsage || !bulkUsage.gt(0) || unit === null || unit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.bulkUnit ?? "0", undefined, 2));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), D(shownTotals.filmAmount), D(shownTotals.copperAmount), D(shownTotals.customAmount), unit.times(bulkUsage), D(shownTotals.setupAmount), ["bulkUnitDisplay", "bulkAmountDisplay"]);
  };

  const commitBulkAmount = (raw: string, node: HTMLElement) => {
    const amount = parseDisplayedNumber(raw);
    if (!shownTotals || amount === null || amount.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.bulkAmount ?? "0"));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), D(shownTotals.filmAmount), D(shownTotals.copperAmount), D(shownTotals.customAmount), amount, D(shownTotals.setupAmount), ["bulkUnitDisplay", "bulkAmountDisplay"]);
  };

  const commitSetupUnit = (raw: string, node: HTMLElement) => {
    const quantity = parseDecimal(form.setupQuantity);
    const unit = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0) || unit === null || unit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.setupUnit ?? "0", undefined, 2));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), D(shownTotals.filmAmount), D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), unit.times(quantity), ["setupUnitDisplay", "setupAmountDisplay"]);
  };

  const commitSetupAmount = (raw: string, node: HTMLElement) => {
    const amount = parseDisplayedNumber(raw);
    if (!shownTotals || amount === null || amount.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.setupAmount ?? "0"));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), D(shownTotals.filmAmount), D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), amount, ["setupUnitDisplay", "setupAmountDisplay"]);
  };

  const commitSetupQuantity = (raw: string, node: HTMLElement) => {
    const quantity = parseDisplayedNumber(raw);
    if (!shownTotals || (parsedSetupCost.gt(0) && (!quantity || !quantity.gt(0)))) {
      rejectInvalidNumber(node, numberDisplay(form.setupQuantity));
      return;
    }
    applyPatch({
      setupQuantity: quantity && quantity.gt(0) ? quantity.toString() : "",
      setupUnitDisplay: "",
      setupAmountDisplay: "",
      pricePerPieceDisplay: "",
      subtotalDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const commitFilmMeterUnit = (raw: string, node: HTMLElement) => {
    const orderLength = parseDecimal(form.filmOrderLengthM);
    const meterUnit = parseDisplayedNumber(raw);
    if (!shownTotals || !orderLength || !orderLength.gt(0) || meterUnit === null || meterUnit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.filmUnit ?? "0"));
      return;
    }
    const clampedMeterUnit = form.printingMethod === "gravure"
      ? clampGravureFilmMeterUnit(meterUnit, gravureFilmCostPerMeter)
      : meterUnit;
    applyLineTotals(D(shownTotals.fillingUnit), clampedMeterUnit.times(orderLength), D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), D(shownTotals.setupAmount), ["filmUnitDisplay", "filmPouchUnitDisplay", "filmAmountDisplay"]);
  };

  const commitFilmPouchUnit = (raw: string, node: HTMLElement) => {
    const quantity = parseDecimal(form.quantity);
    const pouchUnit = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0) || pouchUnit === null || pouchUnit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.filmPouchUnit ?? "0", undefined, 2));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), pouchUnit.times(quantity), D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), D(shownTotals.setupAmount), ["filmUnitDisplay", "filmPouchUnitDisplay", "filmAmountDisplay"]);
  };

  const commitFilmAmount = (raw: string, node: HTMLElement) => {
    const amount = parseDisplayedNumber(raw);
    if (!shownTotals || amount === null || amount.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.filmAmount ?? "0"));
      return;
    }
    applyLineTotals(D(shownTotals.fillingUnit), amount, D(shownTotals.copperAmount), D(shownTotals.customAmount), D(shownTotals.bulkAmount), D(shownTotals.setupAmount), ["filmUnitDisplay", "filmPouchUnitDisplay", "filmAmountDisplay"]);
  };

  const commitCopperUnit = (raw: string, node: HTMLElement) => {
    const quantity = parseDecimal(form.copperColorCount);
    const unit = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0) || unit === null || unit.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.copperUnit ?? "0", undefined, 2));
      return;
    }
    const copperAmount = unit.times(quantity);
    applyLineTotals(D(shownTotals.fillingUnit), D(shownTotals.filmAmount), copperAmount, D(shownTotals.customAmount), D(shownTotals.bulkAmount), D(shownTotals.setupAmount), ["copperUnitDisplay", "copperAmountDisplay"]);
  };

  const commitCopperAmount = (raw: string, node: HTMLElement) => {
    const quantity = parseDecimal(form.copperColorCount);
    const amount = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0) || amount === null || amount.lt(0)) {
      rejectInvalidNumber(node, moneyDisplay(shownTotals?.copperAmount ?? "0"));
      return;
    }
    commitCopperUnit(amount.div(quantity).toString(), node);
  };

  const commitCopperColorQuantity = (raw: string, node: HTMLElement) => {
    const quantity = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0)) {
      rejectInvalidNumber(node, numberDisplay(form.copperColorCount));
      return;
    }
    applyPatch({
      copperColorCount: quantity.toString(),
      copperUnitDisplay: "",
      copperAmountDisplay: "",
      fillingUnitDisplay: "",
      bulkUnitDisplay: "",
      bulkAmountDisplay: "",
      setupUnitDisplay: "",
      setupAmountDisplay: "",
      fillingAmountDisplay: "",
      filmUnitDisplay: "",
      filmPouchUnitDisplay: "",
      filmAmountDisplay: "",
      adjustmentDisplay: "",
      subtotalDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const commitCustomQuantity = (raw: string, node: HTMLElement) => {
    const quantity = parseDisplayedNumber(raw);
    if (!shownTotals || !quantity || !quantity.gt(0)) {
      rejectInvalidNumber(node, formatNumber(form.customQuantity, 0));
      return;
    }
    applyPatch({
      customQuantity: quantity.toString(),
      customUnitDisplay: "",
      customAmountDisplay: "",
      fillingUnitDisplay: "",
      bulkUnitDisplay: "",
      bulkAmountDisplay: "",
      setupUnitDisplay: "",
      setupAmountDisplay: "",
      fillingAmountDisplay: "",
      filmUnitDisplay: "",
      filmPouchUnitDisplay: "",
      filmAmountDisplay: "",
      copperUnitDisplay: "",
      copperAmountDisplay: "",
      adjustmentDisplay: "",
      subtotalDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const applyEditedSubtotal = (subtotal: Decimal) => {
    if (!shownTotals || !totals?.quantity.gt(0)) return;
    setSaveError("");
    // 明細（充填・フィルム・銅版など）はユーザーの入力値を優先して固定し、
    // 小計との差額は端数調整ラインで吸収する。明細を勝手に再配分しない。
    // 端数調整・税・合計は小計から毎回再計算されるため、手入力の残りをここで初期化する(H)。
    applyPatch({
      subtotalDisplay: subtotal.toString(),
      adjustmentDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const commitSheetSubtotal = (raw: string, node: HTMLElement) => {
    const subtotal = parseDisplayedNumber(raw);
    const currentDisplay = moneyDisplay(shownTotals?.subtotal ?? "0", form.subtotalDisplay);
    if (!shownTotals || !totals?.quantity.gt(0) || subtotal === null || subtotal.lt(0)) {
      rejectInvalidNumber(node, currentDisplay);
      return;
    }
    invalidatePanelDrafts();
    applyEditedSubtotal(subtotal);
  };

  const commitSheetTax = (raw: string, node: HTMLElement) => {
    const tax = parseDisplayedNumber(raw);
    const currentDisplay = moneyDisplay(shownTotals?.tax ?? "0", form.taxDisplay);
    if (!shownTotals || tax === null || tax.lt(0)) {
      rejectInvalidNumber(node, currentDisplay);
      return;
    }
    invalidatePanelDrafts();
    applyPatch({ taxDisplay: tax.toString() });
  };

  const commitSheetGrandTotal = (raw: string, node: HTMLElement) => {
    const grandTotal = parseDisplayedNumber(raw);
    const currentDisplay = moneyDisplay(shownTotals?.grandTotal ?? "0", form.grandTotalDisplay);
    if (!shownTotals || !totals || grandTotal === null || grandTotal.lt(0)) {
      rejectInvalidNumber(node, currentDisplay);
      return;
    }
    const subtotal = quotationSubtotalFromGrandTotal(grandTotal, totals.taxRate);
    if (subtotal === null) {
      rejectInvalidNumber(node, currentDisplay);
      setSaveError("この税込合計は設定した税率では入力できません。小計または別の合計金額を入力してください。");
      return;
    }
    // 旧見積では同じ税抜小計でも税込合計の端数が異なることがある。
    invalidatePanelDrafts();
    if (subtotal.eq(shownTotals.subtotal)) {
      setSaveError("");
      applyPatch({ taxDisplay: grandTotal.minus(subtotal).toString(), grandTotalDisplay: grandTotal.toString() });
      return;
    }
    applyEditedSubtotal(subtotal);
  };

  const commitAdjustment = (raw: string, node: HTMLElement) => {
    const adjustment = parseDisplayedNumber(raw);
    const currentDisplay = adjustmentMoneyDisplay(shownTotals?.adjustment ?? "-");
    if (!shownTotals || adjustment === null) {
      rejectInvalidNumber(node, currentDisplay);
      return;
    }
    // 단순조정을 직접 고치면 소계 고정을 풀고(명세+조정 = 소계), 세금·합계는 파생값으로
    // 다시 계산한다(F: 발행 검증기의 줄 합+조정 = 소계 정합).
    invalidatePanelDrafts();
    applyPatch({
      adjustmentDisplay: adjustment.toString(),
      subtotalDisplay: "",
      taxDisplay: "",
      grandTotalDisplay: "",
    });
  };

  const commitQuantity = (raw: string, node: HTMLElement) => {
    const quantity = parseDisplayedNumber(raw);
    if (!quantity || quantity.lte(0)) {
      rejectInvalidNumber(node, formatNumber(form.quantity, 0));
      return;
    }
    // 수량 변경: 사용자가 직접 친 단가(개당 표시)와 합계 표시는 유지하고,
    // 수량에 비례하는 금액 표시만 자동 계산값으로 되돌린다.
    invalidatePanelDrafts();
    applyPatch({
      quantity: quantity.toString(),
      bulkAmountDisplay: "",
      setupAmountDisplay: "",
      fillingAmountDisplay: "",
      filmPouchUnitDisplay: "",
      filmAmountDisplay: "",
      copperAmountDisplay: "",
      customAmountDisplay: "",
      adjustmentDisplay: "",
    });
  };

  return (
    <main className="quote-page">
      <section className="issue-workbench" data-testid="issue-required-fields" aria-label="見積書発行ワークベンチ">
        {unresolvedQuoteOwner ? (
          <p className="error" role="alert" data-testid="unresolved-quote-owner">
            作成者の会社ドメインを解決できないため、見積書のブランド表示と発行はできません。（unresolved_quote_owner）
          </p>
        ) : null}
        <section className="quote-header" aria-labelledby="quote-toolbar-title">
          <div className="quote-header-top">
            <div className="quote-header-title">
              <div>
                <h1 id="quote-toolbar-title">見積書発行</h1>
                <p className="quote-workbench-subtitle">顧客情報・発行・A4出力をここで完結</p>
              </div>
              <div className="quote-status-chips">
                {sourceVersion ? (
                  <span className="chip chip-ok" title={sourceVersion}>
                    連携済み
                  </span>
                ) : (
                  <span className="chip chip-muted">未連携</span>
                )}
                {quoteDraftStale || digitalDraftNeedsRecalculation ? <span className="chip chip-warn">要再計算</span> : null}
                {selectedCandidateShortage ? <span className="chip chip-info">数量調整</span> : null}
                {!issueReady ? <span className="chip chip-warn">入力不足</span>
                  : !quoteDraftStale && !digitalDraftNeedsRecalculation ? <span className="chip chip-ok">発行可能</span> : null}
              </div>
            </div>
            <div className="toolbar-actions no-print">
              <button className="button secondary" type="button" onClick={() => { sessionStorage.removeItem(ACTIVE_REVISION_KEY); router.push("/"); }}>シミュレーターから取込</button>
              {gravureRevision ? (
                <button className="button secondary" type="button" disabled={recalculatingPrices || saving} onClick={() => void recalculateCurrentPrices()}>
                  {recalculatingPrices ? "再計算中..." : "現行マスターで再計算"}
                </button>
              ) : null}
              <button className="btn-issue" type="button" data-testid="save-history" disabled={issueButtonDisabled || gravureIssueBlocked} onClick={() => void saveToHistory()}>
                {saving ? "発行中..." : savedAt ? `発行済 ${savedAt}` : "見積書を発行"}
              </button>
              <button
                className="button"
                type="button"
                data-testid="print-pdf"
                disabled={linkedQuoteActionsDisabled || pdfDownloading}
                onClick={() => void printPdf()}
              >
                {pdfDownloading ? "出力中..." : "PDF出力（A4）"}
              </button>
              <button className="button secondary" type="button" disabled={linkedQuoteActionsDisabled || checklistOpening || gravureIssueBlocked || digitalDraftNeedsRecalculation} title="現在の見積内容を保存し、計算確認チェックリストを開きます" data-testid="open-checklist" onClick={() => void openChecklist()}>
                {checklistOpening ? "作成中..." : "計算確認チェックリスト"}
              </button>
            </div>
          </div>
          <div className="quote-header-meta">
            {taxRateMismatch ? (
              <p className="header-alert" role="alert" data-testid="tax-rate-warning">
                消費税額が税率計算（{formatNumber(Number(form.taxRatePercent), 0)}%）と一致しません。小計×税率の自動計算値に戻すまで、発行が拒否されることがあります。
              </p>
            ) : null}
            {digitalDraftNeedsRecalculation ? (
              <div className="header-alert" role="alert" data-testid="digital-recalculation-warning">
                {missingDigitalChecklist
                  ? "修正見積の計算チェックリストがありません。保存済みの単価で続けるには、履歴から元の見積書を復元し直してください。"
                  : "発行に必要な原反単価の計算根拠を確認できません。現行のマスター単価で再計算してください。"}
                {missingDigitalChecklist ? (
                  <button className="button secondary" type="button" onClick={() => router.push("/history")}>履歴に戻る</button>
                ) : null}
                {digitalRequest ? (
                  <button className="button secondary" type="button" disabled={recalculatingPrices || saving} onClick={() => void recalculateCurrentPrices()}>
                    {recalculatingPrices ? "再計算中..." : "現行の単価で再計算"}
                  </button>
                ) : (
                  <button className="button secondary" type="button" onClick={() => { sessionStorage.removeItem(ACTIVE_REVISION_KEY); router.push("/"); }}>シミュレーターで再計算</button>
                )}
              </div>
            ) : null}
            {pricesRecalculated ? <p className="header-note" role="status">{gravureRevision ? "現行マスターで再計算しました。" : "現行の原反単価で再計算しました。"}金額を確認してから発行してください。</p> : null}
            {quoteDraftStale ? (
              <p className="header-alert" role="alert" data-testid="stale-quote-warning">
                {quoteDraftStaleReason === "margin-not-recalculated"
                  ? "目標利益率を変更したあと、まだ再計算していません。シミュレーターで「選択したプランを再計算」を実行してから見積書を作成してください。"
                  : "この見積書は古くなっています。シミュレーターの条件が変わったため、再計算してください。"}
              </p>
            ) : null}
            {revisionSimulatorChanged ? (
              <p className="header-alert" role="alert" data-testid="stale-quote-warning">修正発行中にシミュレーターの条件が変わりました。この見積書は保存済みの条件のままです。新しい条件で発行する場合は「シミュレーターから取込」を使ってください。</p>
            ) : null}
            {gravureIssueBlocked ? (
              <p className="header-alert" role="alert" data-testid="gravure-edited-warning">
                グラビア見積は自動計算した単価・金額でのみ発行できます（変更あり: {gravureEditedFields.join("、")}）。
                <button className="button secondary" type="button" data-testid="reset-automatic-pricing" onClick={resetToAutomaticPricing}>自動計算に戻す</button>
              </p>
            ) : null}
            {gravureMargin ? (
              <p className="header-note" data-testid="gravure-actual-margin">
                ①加工費＋②段取り・清掃費＋③フィルムの実利益率 {gravureMargin.actualMargin.times(100).toDecimalPlaces(2).toString()}%（目標 {D(form.targetMargin).times(100).toDecimalPlaces(2).toString()}%、原価 {formatCurrency(gravureMargin.baseCostTotal.toString(), 1)} ／ 販売 {formatCurrency(gravureMargin.salesTotal.toString(), 0)}{gravureMargin.connectedSurchargeRate.gt(0) ? `、連結加算 +${gravureMargin.connectedSurchargeRate.times(100).toString()}% 含む` : ""}）
              </p>
            ) : null}
            {selectedCandidateShortage ? (
              <p className="header-alert" role="alert" data-testid="shortage-quote-warning">数量調整プランが選択されています。元の発注数が必要な場合は「元の数量へ戻る」を実行してください。</p>
            ) : null}
            {saveError ? <p className="error" role="alert" data-testid="save-error">{saveError}</p> : null}
            {salePanel ? (
              <section className="sale-adjust-panel" data-testid="sale-adjust-panel" aria-label="原価・販売価格の確認">
                <div className="sale-adjust-body">
                  <dl className="sale-adjust-grid">
                    <div><dt>原価（1個）</dt><dd data-testid="panel-cost-per-piece">{moneyDisplay(salePanel.costPerPiece.toString(), undefined, 2)}</dd></div>
                    <div><dt>販売価格合計（税抜）</dt><dd data-testid="panel-sale-total">{moneyDisplay(salePanel.subtotal.toString())}</dd></div>
                    <div><dt>利益（1個）</dt><dd data-testid="panel-profit-per-piece" className={salePanel.hasNoProfit ? "sale-adjust-loss" : undefined}>{moneyDisplay(salePanel.profitPerPiece.toString(), undefined, 2)}</dd></div>
                    <div><dt>原価合計</dt><dd data-testid="panel-cost-total">{moneyDisplay(salePanel.costTotal.toString())}</dd></div>
                    <div><dt>利益合計</dt><dd data-testid="panel-profit-total" className={salePanel.hasNoProfit ? "sale-adjust-loss" : undefined}>{moneyDisplay(salePanel.profitTotal.toString())}</dd></div>
                    <div><dt>利益率</dt><dd data-testid="panel-margin-display">{salePanel.marginPercent.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString()}%{salePanel.isManual ? <span className="sale-adjust-manual" data-testid="panel-manual-badge">手動</span> : null}</dd></div>
                  </dl>
                  <div className="sale-adjust-inputs">
                    {form.printingMethod === "gravure" ? (
                      <p className="sale-adjust-note" data-testid="panel-gravure-note">グラビアは明細で調整します。</p>
                    ) : (
                      <>
                        <label className="sale-adjust-field"><span>販売単価</span><input data-testid="panel-price-input" aria-label="販売単価" inputMode="decimal" value={panelPriceDraft ?? salePanel.priceText} onChange={(event) => setPanelPriceDraft(event.target.value)} onBlur={commitPanelPriceDraft} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>
                        <label className="sale-adjust-field"><span>利益率（%）<span className="sale-adjust-actual" data-testid="panel-margin-actual">実績 {salePanel.marginText}%</span></span><input data-testid="panel-margin-input" aria-label="利益率" inputMode="decimal" value={panelMarginDraft ?? salePanel.marginText} onChange={(event) => setPanelMarginDraft(event.target.value)} onBlur={commitPanelMarginDraft} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>
                      </>
                    )}
                    <button className="button secondary small" type="button" data-testid="panel-reset-auto" onClick={resetPanelToAutomatic}>自動値に戻す</button>
                  </div>
                </div>
                {salePanel.hasNoProfit ? (
                  <p className="sale-adjust-warning" role="alert" data-testid="panel-warning">利益が0以下です。販売単価を原価（{moneyDisplay(salePanel.costPerPiece.toString(), undefined, 2)}）以上にしてください。</p>
                ) : null}
              </section>
            ) : null}
            {issueSuccessMessage ? (
              <p className="issue-success" role="status" data-testid="issue-success">{issueSuccessMessage} <button className="button secondary small" type="button" onClick={() => router.push("/history")}>履歴を見る</button></p>
            ) : null}
          </div>
        </section>

        {(
        <div className="issue-required-fields quote-issue-panel" aria-label="発行入力">
          <div className="issue-panel-top no-print">
            <form
              ref={customerSearchRef}
              className="customer-master-controls"
              onSubmit={(event) => {
                event.preventDefault();
                const query = customerSearchTerm.trim();
                if (query) void loadCustomerMaster();
              }}
            >
              <div className="customer-search-wrapper">
                <label className="customer-search-field">
                  顧客コード・検索
                  <input
                    value={customerSearchTerm}
                    onFocus={() => {
                      setCustomerSearchOpen(true);
                      void searchCustomerMaster(customerSearchTerm.trim());
                    }}
                    onBlur={(event) => {
                      // ドロップダウン内の「続きを表示」や顧客選択では一覧を閉じない。
                      if (customerSearchRef.current?.contains(event.relatedTarget as Node | null)) return;
                      window.setTimeout(() => setCustomerSearchOpen(false), 150);
                    }}
                  onChange={(event) => {
                    const value = event.target.value;
                    setCustomerSearchTerm(value);
                    applyPatch({ customerCode: value });
                  }}
                    placeholder="C-001 または 会社名"
                    data-testid="customer-search-input"
                  />
                </label>
                {customerSearchOpen && (customerSearchResults.length > 0 || customerSearchStatus !== "idle") ? (
                  <div
                    className="customer-search-results"
                    data-testid="customer-search-results"
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    {customerSearchStatus === "loading" ? (
                      <p className="customer-search-count">検索中...</p>
                    ) : (
                      <p className="customer-search-count" data-testid="customer-search-count">
                        {customerSearchResults.length >= 500 ? "500件以上" : `${customerSearchResults.length}件`}の顧客が一致しました
                      </p>
                    )}
                    {visibleCustomerSearchResults.map((customer) => (
                      <div key={`${customer.ownerDomain}-${customer.customerCode}`} className="customer-search-result-row">
                        <button type="button" onClick={() => selectCustomerMaster(customer)}>
                          <strong>{customer.customerCode}</strong>
                          <span>{customer.customerName}</span>
                          <small>{customer.customerAddress || "住所未登録"}</small>
                          {customer.customerEmail ? <small>{customer.customerEmail}</small> : null}
                        </button>
                      </div>
                    ))}
                    {customerSearchResults.length > visibleCustomerSearchResults.length ? (
                      <button
                        type="button"
                        className="customer-search-more"
                        onClick={() => setCustomerSearchVisibleCount((count) => Math.min(count + 50, customerSearchResults.length))}
                      >
                        続きを表示（残り {customerSearchResults.length - visibleCustomerSearchResults.length}件）
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <button
                className="button secondary"
                type="button"
                data-testid="generate-customer-code"
                disabled={customerCodeGenerating || customerMasterStatus.saving}
                onClick={() => void generateCustomerCode()}
              >
                新規コード発行
              </button>
              <button
                className="button secondary"
                type="button"
                disabled={customerSearchStatus === "loading" || !customerSearchTerm.trim()}
                onClick={() => void searchCustomerMaster(customerSearchTerm.trim())}
              >
                検索
              </button>
              <button
                className="button secondary"
                type="button"
                disabled={customerMasterStatus.loading || !customerSearchTerm.trim()}
                onClick={() => void loadCustomerMaster()}
              >
                読込
              </button>
              <button
                className="button secondary"
                type="button"
                disabled={customerMasterStatus.saving || !form.customerCode.trim() || !form.customerName.trim()}
                title={!form.customerCode.trim() || !form.customerName.trim() ? "顧客コードと会社名を入力してください" : ""}
                onClick={() => void saveCustomerMaster()}
              >
                保存
              </button>
              <button className="button" type="button" data-testid="fill-test-data" onClick={fillTestData}>
                テスト用入力
              </button>
            </form>
            <div className="customer-master-status-slot" aria-live="polite">
              {customerMasterStatus.message ? (
                <p className="customer-master-status" role="status">{customerMasterStatus.message}</p>
              ) : !form.customerName.trim() && form.customerCode.trim() ? (
                <p className="customer-master-status">↓ 会社名を入力すると保存できます</p>
              ) : null}
            </div>
          </div>
          <div className="issue-fields-grid">
            <label className={form.customerName.trim() ? "filled" : "required"}>
              会社名 ★
              <input value={form.customerName} onChange={(e) => update("customerName", e.target.value)} placeholder="株式会社◯◯" />
            </label>
            <label className={form.customerPostalCode.trim() ? "filled" : "required"}>
              郵便番号 ★
              <input value={form.customerPostalCode} onChange={(e) => update("customerPostalCode", e.target.value)} placeholder="123-4567" />
            </label>
            <label className={form.customerTelephone.trim() ? "filled" : "required"}>
              電話番号 ★
              <input value={form.customerTelephone} onChange={(e) => update("customerTelephone", e.target.value)} placeholder="03-1234-5678" />
            </label>
            <label className={(form.customerFax ?? "").trim() ? "filled" : ""}>
              FAX
              <input value={form.customerFax} onChange={(e) => update("customerFax", e.target.value)} placeholder="03-1234-5679" />
            </label>
            <label className={form.customerEmail.trim() ? "filled" : "required"}>
              メールアドレス ★
              <input
                type="email"
                value={form.customerEmail}
                onChange={(e) => update("customerEmail", e.target.value)}
                placeholder="purchase@example.co.jp"
                autoComplete="email"
                data-testid="customer-email-input"
              />
            </label>
            <label className={form.customerAddress.trim() ? "filled" : "required wide"}>
              住所 ★
              <input value={form.customerAddress} onChange={(e) => update("customerAddress", e.target.value)} placeholder="東京都◯◯区..." />
            </label>
            {form.skuNames.map((name, index) => (
              <label key={index} className={name.trim() ? "filled wide" : "required wide"}>
                バルク名（SKU-{index + 1}）★
                <input value={name} onChange={(e) => setForm((old) => ({ ...old, skuNames: old.skuNames.map((v, i) => i === index ? e.target.value : v) }))} placeholder="バルク名を入力" />
              </label>
            ))}
          </div>
          <p className="help">
            {issueReady
              ? "必須項目は入力済みです。顧客情報はこの固定パネルから読込・保存できます。"
              : `入力不足：${missingIssueFields.join("・")}`}
          </p>
        </div>
      )}
      </section>

      <div className="sheet-scroll">
          <article className="a4-sheet" aria-label="お見積書A4プレビュー" id="quote-preview">
          <div className="quote-a4-fit" ref={quoteFitRef}>
          <header className="sheet-header document-header">
            <div className="document-title">
              <p className="english"><EditableText value={form.documentEnglish} label="文書英字タイトル" onCommit={(next) => update("documentEnglish", next.trim())} /></p>
              <h2><EditableText value={form.documentHeading} label="文書タイトル" onCommit={(next) => update("documentHeading", next.trim())} /></h2>
              <dl>
                <div><dt>見積番号</dt><dd>{form.quotationNumber || "-"}</dd></div>
                <div><dt>発行日</dt><dd>{form.issueDate || "-"}</dd></div>
              </dl>
            </div>
          </header>

          <section className="party-grid" aria-label="得意先と発行者情報">
            <div className="party-card customer-card">
              <h3>お見積先</h3>
              <p className="customer-postal"><EditableText value={form.customerPostalCode || "〒"} label="得意先郵便番号" onCommit={(next) => update("customerPostalCode", next.trim())} /></p>
              <p className="customer-address"><EditableText value={form.customerAddress || "得意先住所未入力"} label="得意先住所" onCommit={(next) => update("customerAddress", next.trim())} /></p>
              <p className="customer"><EditableText value={form.customerName || "得意先名未入力"} label="得意先名" onCommit={(next) => update("customerName", next.trim())} /></p>
              <p><EditableText value={`${form.customerContact ? `${form.customerContact} 御中` : "御中"}`} label="得意先担当者" onCommit={(next) => update("customerContact", next.replace(/御中$/, "").trim())} /></p>
              <p className="party-meta">顧客コード: {form.customerCode || "-"} ／ メール: {form.customerEmail || "-"}</p>
              <dl className="condition-list">
                <div><dt>納期</dt><dd><EditableText value={deliveryDateForQuote} label="納期" onCommit={(next) => update("deliveryDate", next.trim())} /></dd></div>
                <div><dt>支払条件</dt><dd><EditableText value={form.paymentTerms || "-"} label="お支払い条件" onCommit={(next) => update("paymentTerms", next.trim())} /></dd></div>
                <div><dt>有効期限</dt><dd><EditableText value={form.validUntil || "-"} label="見積有効期限" onCommit={(next) => update("validUntil", next.trim())} /></dd></div>
                <div><dt>運送条件</dt><dd><EditableText value={form.shippingTerms || "-"} label="運送条件" onCommit={(next) => update("shippingTerms", next.trim())} /></dd></div>
              </dl>
              <p className="greeting"><EditableText value={form.greeting} label="宛先文言" multiline onCommit={(next) => update("greeting", next)} /></p>
            </div>
            <aside className="party-card issuer-card" data-testid="issuer-party">
              <h3>お見積発行者</h3>
              <div className="issuer-logo">
                {ownerProfile ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element -- A4 vector PDF rendering uses an ordinary img and preserves the exact rendered size. */}
                    <img
                      className="issuer-brand-logo"
                      src={ownerProfile.logoUrl}
                      width={100}
                      height={45}
                      alt={ownerProfile.logoAlt}
                      data-testid="quote-owner-logo"
                    />
                  </>
                ) : (
                  <span className="logo-mark large" aria-hidden="true">?</span>
                )}
                <div>
                  <strong>{form.issuerName}</strong>
                  <small>{form.issuerEnglishName}</small>
                </div>
              </div>
              <address>
                <span>{`${form.issuerPostalCode} ${form.issuerAddress}`}</span><br />
                <span className="issuer-contact-line" data-testid="issuer-telephone-fax">
                  <span>{`${form.issuerTelephone} / ${form.issuerFax}`}</span>
                </span>
                <span className="issuer-contact-line" data-testid="issuer-website">
                  <span>{form.issuerWebsite}</span>
                </span>
              </address>
              <dl className="issuer-contact-list" data-testid="issuer-party-contact-list">
                <div><dt>担当</dt><dd data-testid="issuer-contact-name">{issuerContact.contactName ? shortIssuerContactName(issuerContact.contactName) : "-"}</dd></div>
                <div><dt>MAIL</dt><dd>{issuerContact.email || "-"}</dd></div>
                {showIssuerContactTelephone ? (
                  <div data-testid="issuer-party-telephone"><dt>TEL</dt><dd>{issuerContact.telephone}</dd></div>
                ) : null}
              </dl>
            </aside>
          </section>

          <section className="quote-spec" aria-labelledby="quote-spec-title" data-testid="quote-spec">
            <h3 id="quote-spec-title">お見積製品仕様</h3>
            <dl>
              <div><dt>品名</dt><dd className="compact-list"><EditableText value={form.productName} label="見積品名" onCommit={(next) => update("productName", next.trim())} /></dd></div>
              <div>
                <dt>パウチ仕様</dt>
                <dd>
                  <span className="pouch-shape" data-testid="pouch-shape">{pouchDesignLabel(form.calculationRequestJson)}</span>
                  <EditableText value={form.sizeSummary} label="パウチ仕様" onCommit={(next) => update("sizeSummary", next.trim())} />
                </dd>
              </div>
              <div><dt>数量</dt><dd><EditableText value={numberDisplay(form.quantity)} numericValue={form.quantity} label="見積数量" className="money" onCommit={commitQuantity} /> 枚</dd></div>
              <div><dt>充填仕様</dt><dd className="compact-list" data-testid="filling-spec">{fillingSpecDisplay ? (
                <>
                {!fillingSpecDisplay.roomGrid && fillingSpecDisplay.roomUnits.length ? (
                  <>
                    <small data-testid="room-summary">
                      {fillingSpecDisplay.roomUnits.map((unit, index) => (
                        <span className="summary-unit" key={`room-${unit}-${index}`}>
                          {unit}
                          {index < fillingSpecDisplay.roomUnits.length - 1 ? " ／" : ""}
                        </span>
                      ))}
                    </small>
                    <span data-testid="filling-spec-summary">{fillingSpecDisplay.summary}</span>
                  </>
                ) : (
                  <span data-testid="filling-spec-summary">{fillingSpecDisplay.summary}</span>
                )}
                {fillingSpecDisplay.roomGrid && fillingSpecDisplay.roomUnits.length ? (
                  <small className="liquid-summary-grid" data-testid="room-summary">
                    {fillingSpecDisplay.roomUnits.map((unit, index) => (
                      <span className="summary-unit" key={`room-${unit}-${index}`}>{unit}</span>
                    ))}
                  </small>
                ) : null}
                {liquidSummaryUnits.length ? (
                  <small className="liquid-summary-grid" data-testid="liquid-summary">
                    {liquidSummaryUnits.map((unit, index) => (
                      <span className="summary-unit" key={`liquid-${unit}-${index}`}>{unit}</span>
                    ))}
                  </small>
                ) : null}
                {skuSummaryUnits.length ? (
                  <small className="liquid-summary-grid" data-testid="sku-summary">
                    <span className="summary-label">SKU</span>
                    {skuSummaryUnits.map((unit, index) => (
                      <span className="summary-unit" key={`sku-${unit}-${index}`}>{unit}</span>
                    ))}
                  </small>
                ) : null}
                  </>
                ) : "-"}</dd></div>
              {bulkSupplyOnly ? (
	                <div>
	                  <dt>バルク量</dt>
	                  <dd data-testid="bulk-supply-amount">
		                    <>
			                      {liquidSummaryUnits.length ? (
			                        <span className="bulk-usage-liquid-total">
			                          液別合計
			                          {liquidSummaryUnits.map((unit, index) => (
			                            <span className="summary-unit" key={`supply-liquid-${unit}-${index}`}>{unit}</span>
			                          ))}
			                        </span>
			                      ) : null}
		                      <span className="bulk-usage-total">
                        {`合計 ${formatNumber(calculationChecklistSnapshot?.bulkUsageMl ?? "0")}g`}
		                      </span>
		                      {bulkSupplyOnly ? (
		                        <span className="bulk-usage-note">（貴社ご支給ください）</span>
		                      ) : null}
		                    </>
	                  </dd>
	                </div>
              ) : null}
              <div><dt>フィルム構成</dt><dd><EditableText value={form.filmComposition || DEFAULT_FILM_COMPOSITION} label="フィルム構成" onCommit={(next) => update("filmComposition", next.trim())} /></dd></div>
            </dl>
          </section>

          

          {shownTotals ? (
            <>
              <section className="price-highlight">
                <div className="price-card price-card-muted">
                  <div className="price-card-head">
                    <span className="price-label">パウチ単価</span>
                    <span className="price-condition">（バルク等除く／税抜）</span>
                  </div>
                  <div className="price-value-row">
                    <strong data-testid="quote-pouch-price-per-piece" className="price-value">
                      <span className="money">{moneyDisplay(shownTotals.pouchPricePerPiece, undefined, 2)}</span>
                    </strong>
                    <small className="price-unit">/枚</small>
                  </div>
                </div>
                <div className="price-card price-card-primary">
                  <div className="price-card-head">
                    <span className="price-label">総費用込単価</span>
                    <span className="price-condition">（金型・銅版含む／税抜）</span>
                  </div>
                  <div className="price-value-row">
                    <strong data-testid="quote-price-per-piece" className="price-value">
                      <span className="money">{moneyDisplay(shownTotals.pricePerPiece, undefined, 2)}</span>
                    </strong>
                    <small className="price-unit">/枚</small>
                  </div>
                </div>
                <div className="price-card">
                  <div className="price-card-head">
                    <span className="price-label">数量</span>
                  </div>
                  <div className="price-value-row">
                    <strong className="price-value">
                      <EditableText value={numberDisplay(form.quantity)} numericValue={form.quantity} label="数量" className="money" onCommit={commitQuantity} />
                    </strong>
                    <small className="price-unit">枚</small>
                  </div>
                </div>
                <div className="price-card price-card-total">
                  <div className="price-card-head">
                    <span className="price-label">税込合計</span>
                  </div>
                  <div className="price-value-row">
                    <strong className="price-value">
                      <EditableText value={moneyDisplay(shownTotals.grandTotal, form.grandTotalDisplay)} numericValue={shownTotals.grandTotal} label="税込合計" className="money" onCommit={commitSheetGrandTotal} />
                    </strong>
                  </div>
                </div>
              </section>

              <table className="quote-table">
                <thead>
                  <tr>
                    <th scope="col">品名・仕様</th>
                    <th scope="col">単価</th>
                    <th scope="col">数量</th>
                    <th scope="col">金額</th>
                  </tr>
                </thead>
                <tbody>
                  {D(shownTotals.bulkAmount).gt(0) ? (
                    <tr data-testid="bulk-line">
                      <td>
                        <strong><EditableText value={form.bulkItemName} label="バルク項目名" onCommit={(next) => update("bulkItemName", next.trim())} /></strong>
                        <small><EditableText value={form.bulkItemDescription} label="バルク説明" multiline onCommit={(next) => update("bulkItemDescription", next)} /></small>
                      </td>
                      <td data-testid="bulk-unit-price"><EditableText value={moneyDisplay(shownTotals.bulkUnit, form.bulkUnitDisplay, 2)} numericValue={shownTotals.bulkUnit} label="バルク販売単価" className="money" onCommit={commitBulkUnit} /> /g</td>
                      <td data-testid="bulk-usage">{formatNumber(calculationChecklistSnapshot?.bulkUsageMl ?? "0")} g</td>
                      <td><EditableText value={moneyDisplay(shownTotals.bulkAmount, form.bulkAmountDisplay)} numericValue={shownTotals.bulkAmount} label="バルク金額" className="money" onCommit={commitBulkAmount} /></td>
                    </tr>
                  ) : null}
                  <tr>
                    <td>
                      <strong><EditableText value={form.fillingItemName} label="充填・加工項目名" onCommit={(next) => update("fillingItemName", next.trim())} /></strong>
                      <small><EditableText value={form.fillingItemDescription} label="充填・加工説明" multiline onCommit={(next) => update("fillingItemDescription", next)} /></small>
                    </td>
                    <td data-testid="filling-unit-price"><EditableText value={moneyDisplay(shownTotals.fillingUnit, form.fillingUnitDisplay, 2)} numericValue={shownTotals.fillingUnit} label="充填・加工単価" className="money" onCommit={commitFillingUnit} /></td>
                    <td><EditableText value={numberDisplay(form.quantity)} numericValue={form.quantity} label="充填・加工数量" className="money" onCommit={commitQuantity} /> 枚</td>
                    <td><EditableText value={moneyDisplay(shownTotals.fillingAmount, form.fillingAmountDisplay)} numericValue={shownTotals.fillingAmount} label="充填・加工金額" className="money" onCommit={commitFillingAmount} /></td>
                  </tr>
                  <tr>
                    <td>
                      <strong><EditableText value={form.filmItemName} label="フィルム項目名" onCommit={(next) => update("filmItemName", next.trim())} />（{form.printingMethod === "gravure" ? "グラビア印刷" : "デジタル印刷"}）</strong>
                      <small className="film-printing" data-testid="film-printing-method">印刷方式：{form.printingMethod === "gravure" ? "グラビア印刷" : "デジタル印刷"}</small>
                      {calculationChecklistSnapshot?.sascheCandidate ? (
                        <small className="film-composition">
                          採用条件：{calculationChecklistSnapshot.sascheCandidate.laneCount}丁 /
                          {calculationChecklistSnapshot.sascheCandidate.printTierM}m印刷 /
                          幅{formatNumber(calculationChecklistSnapshot.sascheCandidate.matchedWidthMm, 0)}mm
                        </small>
                      ) : null}
                    </td>
                    <td>
                      <span data-testid="film-meter-price"><EditableText value={moneyDisplay(shownTotals.filmUnit, form.filmUnitDisplay, 2)} numericValue={shownTotals.filmUnit} label="フィルム販売m単価" className="money" onCommit={commitFilmMeterUnit} /> /m</span>
                      <small data-testid="film-pouch-price">パウチ換算 <EditableText value={moneyDisplay(shownTotals.filmPouchUnit, form.filmPouchUnitDisplay, 2)} numericValue={shownTotals.filmPouchUnit} label="フィルムパウチ換算単価" className="money" onCommit={(next, node) => commitFilmPouchUnit(next, node)} /> /枚</small>
                    </td>
                    <td><span data-testid="film-order-length"><EditableText value={numberDisplay(shownTotals.filmOrderLength, form.filmOrderLengthM)} numericValue={shownTotals.filmOrderLength} label="フィルム発注長さ" onCommit={(next, node) => {
                      const length = parseDisplayedNumber(next);
                      if (!length || !length.gt(0)) {
                        rejectInvalidNumber(node, numberDisplay(form.filmOrderLengthM));
                        return;
                      }
                      applyPatch({
                        filmOrderLengthM: length.toString(),
                        fillingUnitDisplay: "",
                        bulkUnitDisplay: "",
                        bulkAmountDisplay: "",
                        setupUnitDisplay: "",
                        setupAmountDisplay: "",
                        fillingAmountDisplay: "",
                        filmUnitDisplay: "",
                        filmPouchUnitDisplay: "",
                        filmAmountDisplay: "",
                        adjustmentDisplay: "",
                        subtotalDisplay: "",
                        taxDisplay: "",
                        grandTotalDisplay: "",
                      });
                    }} /> m</span></td>
                    <td><EditableText value={moneyDisplay(shownTotals.filmAmount, form.filmAmountDisplay)} numericValue={shownTotals.filmAmount} label="フィルム金額" className="money" onCommit={commitFilmAmount} /></td>
                  </tr>
                  {shownTotals && combineInitialFees ? (
                    <tr data-testid="combined-initial-fee-line">
                      <td>
                        <strong>初期費用（銅版・セットアップ・金型）</strong>
                      </td>
                      <td>—</td>
                      <td>—</td>
                      <td className="money">{moneyDisplay(D(shownTotals.copperAmount).plus(shownTotals.setupAmount).plus(shownTotals.customAmount).toString())}</td>
                    </tr>
                  ) : shownTotals && D(shownTotals.copperAmount).gt(0) ? (
                    <tr>
                      <td>
                      <strong><EditableText value={form.copperItemName} label="銅版費項目名" onCommit={(next) => update("copperItemName", next.trim())} /></strong>
                      <small><EditableText value={form.copperItemDescription} label="銅版費説明" multiline onCommit={(next) => update("copperItemDescription", next)} /></small>
                      <small className="film-composition">印刷色1色につき新規銅版1本を作成します。</small>
                      </td>
                      <td><EditableText value={moneyDisplay(shownTotals.copperColorUnit, form.copperUnitDisplay, 0)} numericValue={shownTotals.copperColorUnit} label="銅版費単価" className="money" onCommit={commitCopperUnit} /> /色</td>
                      <td><EditableText value={numberDisplay(form.copperColorCount)} numericValue={form.copperColorCount} label="銅版費数量" className="money" onCommit={commitCopperColorQuantity} /> 色</td>
                      <td><EditableText value={moneyDisplay(shownTotals.copperAmount, form.copperAmountDisplay)} numericValue={shownTotals.copperAmount} label="銅版費金額" className="money" onCommit={commitCopperAmount} /></td>
                    </tr>
                  ) : null}
                  {!combineInitialFees && shownTotals && D(shownTotals.setupAmount).gt(0) ? (
                    <tr data-testid="setup-line">
                      <td>
                        <strong><EditableText value={form.setupItemName} label="セットアップ項目名" onCommit={(next) => update("setupItemName", next.trim())} /></strong>
                        <small><EditableText value={form.setupItemDescription} label="セットアップ説明" multiline onCommit={(next) => update("setupItemDescription", next)} /></small>
                      </td>
                      <td data-testid="setup-unit-price"><EditableText value={moneyDisplay(shownTotals.setupUnit, form.setupUnitDisplay, 2)} numericValue={shownTotals.setupUnit} label="セットアップ販売単価" className="money" onCommit={commitSetupUnit} /> /個</td>
                      <td><EditableText value={numberDisplay(form.setupQuantity)} numericValue={form.setupQuantity} label="セットアップ数量" className="money" onCommit={commitSetupQuantity} /> 個</td>
                      <td><EditableText value={moneyDisplay(shownTotals.setupAmount, form.setupAmountDisplay)} numericValue={shownTotals.setupAmount} label="セットアップ金額" className="money" onCommit={commitSetupAmount} /></td>
                    </tr>
                  ) : null}
                  {!combineInitialFees && shownTotals && D(shownTotals.customAmount).gt(0) ? (
                    <tr data-testid="custom-line">
                      <td>
                        <strong><EditableText value={form.customItemName} label="カスタム費用項目名" onCommit={(next) => update("customItemName", next.trim())} /></strong>
                        <small><EditableText value={form.customItemDescription} label="カスタム費用説明" multiline onCommit={(next) => update("customItemDescription", next)} /></small>
                      </td>
                      <td data-testid="custom-unit-price"><span className="money">{moneyDisplay(shownTotals.customUnit, undefined, 2)}</span> /個</td>
                      <td><EditableText value={numberDisplay(form.customQuantity)} numericValue={form.customQuantity} label="カスタム費用数量" className="money" onCommit={commitCustomQuantity} /> 個</td>
                      <td><span className="money" data-testid="custom-amount-fixed">{moneyDisplay(shownTotals.customAmount, undefined, 2)}</span></td>
                    </tr>
                  ) : null}
                  <tr>
                    <td>
                      <strong><EditableText value={form.roundingItemName} label="端数調整項目名" onCommit={(next) => update("roundingItemName", next.trim())} /></strong>
                      <small><EditableText value={form.roundingItemDescription} label="端数調整説明" multiline onCommit={(next) => update("roundingItemDescription", next)} /></small>
                    </td>
                    <td>—</td>
                    <td>—</td>
                    <td data-testid="rounding-adjustment">
                      <EditableText value={adjustmentMoneyDisplay(shownTotals.adjustment)} numericValue={shownTotals.adjustment} label="端数調整" className="money" onCommit={commitAdjustment} />
                    </td>
                  </tr>
                </tbody>
              </table>

              <section className="total-block">
                <div><span><EditableText value={form.subtotalLabel} label="小計ラベル" onCommit={(next) => update("subtotalLabel", next.trim())} /></span><strong><EditableText value={moneyDisplay(shownTotals.subtotal, form.subtotalDisplay)} numericValue={shownTotals.subtotal} label="小計" className="money" onCommit={commitSheetSubtotal} /></strong></div>
                <div><span><EditableText value={form.taxLabel || `消費税（${formatNumber(Number(form.taxRatePercent), 0)}%）`} label="消費税ラベル" onCommit={(next) => update("taxLabel", next.trim())} /></span><strong><EditableText value={moneyDisplay(shownTotals.tax, form.taxDisplay)} numericValue={shownTotals.tax} label="消費税" className="money" onCommit={commitSheetTax} /></strong></div>
                <div className="grand"><span><EditableText value={form.grandTotalLabel} label="合計ラベル" onCommit={(next) => update("grandTotalLabel", next.trim())} /></span><strong><EditableText value={moneyDisplay(shownTotals.grandTotal, form.grandTotalDisplay)} numericValue={shownTotals.grandTotal} label="合計" className="money" onCommit={commitSheetGrandTotal} /></strong></div>
              </section>
            </>
          ) : (
            <p className="error sheet-error" data-testid="calc-invalid-fields">
              金額計算に必要な入力が不正です：{invalidCalculationFields.join("・")}
              <br />右側の編集パネルで該当項目を確認してください。
            </p>
          )}

          <section className="terms">
            <div className="notes" data-testid="quote-notes">
              <strong className="notes-heading">備考</strong>
              <EditableText
                value={formatQuoteNotesForSheet(form.notes)}
                label="備考"
                className="notes-list"
                multiline
                // 改行（<br>/<div>）を失わないよう、ブラウザでは innerText から読む。
                onCommit={(next, node) => update("notes", parseQuoteNotesFromSheet(typeof node.innerText === "string" ? node.innerText : next))}
              />
            </div>
          </section>

          <footer className="sheet-footer">
            <div className="footer-top">
              <p><EditableText value={form.footerNote} label="フッター文言" multiline onCommit={(next) => update("footerNote", next)} /></p>
              <div className="footer-contact" data-testid="footer-contact">
                {issuerContact.companyName ? <span>{issuerContact.companyName}</span> : null}
                {issuerContact.email ? <span>{issuerContact.email}</span> : null}
                {issuerContact.telephone ? <span>{issuerContact.telephone}</span> : null}
              </div>
            </div>
            <div className="approval">
              <div className="approval-seal-group">
                <span className="seal" aria-hidden="true">
                  {approverName.trim() ? <span className="seal-name">{approverName}</span> : null}
                  <EditableText value={form.sealText} label="社内判文言" onCommit={(next) => update("sealText", next.trim())} />
                </span>
              </div>
            </div>
          </footer>
          </div>
          </article>
      </div>


    </main>
  );

  function renderQuotationGuide() {
    const isPriceOverride = isFiniteNumber(form.pricePerPieceDisplay);

    return (
      <details className="editor-group calculation-guide" open data-testid="quote-calculation-guide">
        <summary>直接編集ガイド</summary>
        <div className="calc-guide">
          <p className="calc-formula">
            中央のA4用紙が入力画面です。<strong>「￥」金額・数量・品名・備考をクリック</strong>すると、表示されている文字をそのまま編集できます。
          </p>
          <ol className="calc-steps">
            <li>見積単価を <strong>￥39 → ￥8.1</strong> のように変えると、小計・消費税・合計と明細配分が自動的に更新されます。</li>
            <li>明細の単価・金額を変えた場合も、見積単価と合計が追従します。</li>
            <li>原価・利益の内部計算は保存時に記録し、帳票には表示しません。</li>
          </ol>

	          <p className={`calc-mode ${isPriceOverride ? "override" : "auto"}`}>
            {isPriceOverride ? "現在：保存・編集された見積単価" : "現在：自動計算（グラビアは①加工費＋②段取り・清掃費＋③フィルムの原価合計に目標利益率、銅版・カスタムは原価＋10%）"}
          </p>
        </div>
      </details>
    );
  }
}
