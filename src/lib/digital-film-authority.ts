import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { parseDecimal } from "./decimal";
import { isKaneiTradeUser } from "./film-order-access";
import type { CostParameters } from "./types";
import type { DigitalQuotationSale } from "./digital-quotation-sale";

type FilmUnitPrices = CostParameters["filmUnitPrices"];
type FilmPricingActor = { id: number; email: string; role: string };

export function canManageDigitalFilmPrices(actor: FilmPricingActor): boolean {
  return actor.role === "admin" && isKaneiTradeUser(actor.email);
}

function approvalSigningKey(): string | undefined {
  const secret = process.env.QUOTATION_APPROVAL_SECRET?.trim() || process.env.AUTH_SECRET?.trim();
  return secret || (process.env.NODE_ENV !== "production" ? "pouch-local-digital-film-pricing" : undefined);
}

export function digitalFilmPricesHash(values: unknown): string | null {
  if (!values || typeof values !== "object") return null;
  const table = values as Partial<FilmUnitPrices>;
  const prices = [];
  for (const band of ["lte570", "571to740"] as const) {
    for (const tier of ["500", "1000", "1500"] as const) {
      const raw = table[band]?.[tier];
      const price = typeof raw === "string" ? parseDecimal(raw) : null;
      if (!price || price.lt(0)) return null;
      prices.push(price.toString());
    }
  }
  return createHash("sha256").update(JSON.stringify(prices)).digest("hex");
}

export function signDigitalFilmPriceApproval(
  actor: FilmPricingActor,
  resultHash: string,
  pricesHash: string,
  masterHash: string,
): string | undefined {
  if (!canManageDigitalFilmPrices(actor)) return undefined;
  const key = approvalSigningKey();
  if (!key) return undefined;
  return createHmac("sha256", key).update(JSON.stringify([
    "digital-film-price-approval-v1", actor.id, actor.email, resultHash, pricesHash, masterHash,
  ])).digest("hex");
}

export function hasDigitalFilmPriceApproval(
  approval: unknown,
  actor: FilmPricingActor,
  resultHash: string,
  pricesHash: string,
  masterHash: string,
): boolean {
  if (typeof approval !== "string" || !/^[a-f0-9]{64}$/.test(approval)) return false;
  const expected = signDigitalFilmPriceApproval(actor, resultHash, pricesHash, masterHash);
  return expected !== undefined && timingSafeEqual(Buffer.from(approval, "hex"), Buffer.from(expected, "hex"));
}

const DIGITAL_SALE_APPROVAL_TTL_MS = 15 * 60 * 1000;

function digitalSaleApprovalSignature(
  actor: FilmPricingActor,
  resultHash: string,
  sale: DigitalQuotationSale,
  issuedAt: number,
  expiresAt: number,
): string | undefined {
  const key = approvalSigningKey();
  if (!key) return undefined;
  return createHmac("sha256", key).update(JSON.stringify([
    "digital-sale-price-approval-v2", actor.id, actor.email, resultHash, sale, issuedAt, expiresAt,
  ])).digest("hex");
}

export function signDigitalSalePriceApproval(
  actor: FilmPricingActor,
  resultHash: string,
  sale: DigitalQuotationSale,
): string | undefined {
  if (!canManageDigitalFilmPrices(actor)) return undefined;
  return signIssuedDigitalSaleApproval(actor, resultHash, sale);
}

/**
 * 발행 시점 자체 승인 서명(권한 게이트 없음). 권한은 발행 경로에서
 * canSelfApproveDigitalQuotationSale 로 검사하고, 서명은 resultHash·판매 값·
 * 발행자 신원에 묶여 클라이언트가 위조하거나 다른 견적에 재사용할 수 없다.
 */
export function signIssuedDigitalSaleApproval(
  actor: FilmPricingActor,
  resultHash: string,
  sale: DigitalQuotationSale,
): string | undefined {
  const issuedAt = Date.now();
  const expiresAt = issuedAt + DIGITAL_SALE_APPROVAL_TTL_MS;
  const signature = digitalSaleApprovalSignature(actor, resultHash, sale, issuedAt, expiresAt);
  return signature ? `${issuedAt}.${expiresAt}.${signature}` : undefined;
}

export function verifyDigitalSalePriceApproval(
  approval: unknown,
  actor: FilmPricingActor,
  resultHash: string,
  sale: DigitalQuotationSale,
): { approvedAt: string; expiresAt: string } | null {
  if (typeof approval !== "string") return null;
  const match = /^(\d{1,15})\.(\d{1,15})\.([a-f0-9]{64})$/.exec(approval);
  if (!match) return null;
  const [, issued, expires, signature] = match;
  const issuedAt = Number(issued);
  const expiresAt = Number(expires);
  const now = Date.now();
  if (issuedAt > now || now >= expiresAt || expiresAt - issuedAt !== DIGITAL_SALE_APPROVAL_TTL_MS) return null;
  const expected = digitalSaleApprovalSignature(actor, resultHash, sale, issuedAt, expiresAt);
  if (!expected || !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) return null;
  return { approvedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString() };
}
