import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { parseDecimal } from "./decimal";
import { isKaneiTradeUser } from "./film-order-access";
import type { CostParameters } from "./types";

type FilmUnitPrices = CostParameters["filmUnitPrices"];
type FilmPricingActor = { id: number; email: string; role: string };

export function canManageDigitalFilmPrices(actor: FilmPricingActor): boolean {
  return actor.role === "admin" && isKaneiTradeUser(actor.email);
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
  const secret = process.env.QUOTATION_APPROVAL_SECRET?.trim() || process.env.AUTH_SECRET?.trim();
  const key = secret || (process.env.NODE_ENV !== "production" ? "pouch-local-digital-film-pricing" : undefined);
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

export function signDigitalSalePriceApproval(
  actor: FilmPricingActor,
  resultHash: string,
  sale: { pricePerPiece: string; subtotal: string; tax: string; grandTotal: string },
): string | undefined {
  if (!canManageDigitalFilmPrices(actor)) return undefined;
  const secret = process.env.QUOTATION_APPROVAL_SECRET?.trim() || process.env.AUTH_SECRET?.trim();
  const key = secret || (process.env.NODE_ENV !== "production" ? "pouch-local-digital-film-pricing" : undefined);
  if (!key) return undefined;
  return createHmac("sha256", key).update(JSON.stringify([
    "digital-sale-price-approval-v1",
    actor.id,
    actor.email,
    resultHash,
    sale.pricePerPiece,
    sale.subtotal,
    sale.tax,
    sale.grandTotal,
  ])).digest("hex");
}

export function hasDigitalSalePriceApproval(
  approval: unknown,
  actor: FilmPricingActor,
  resultHash: string,
  sale: { pricePerPiece: string; subtotal: string; tax: string; grandTotal: string },
): boolean {
  if (typeof approval !== "string" || !/^[a-f0-9]{64}$/.test(approval)) return false;
  const expected = signDigitalSalePriceApproval(actor, resultHash, sale);
  return expected !== undefined && timingSafeEqual(Buffer.from(approval, "hex"), Buffer.from(expected, "hex"));
}
