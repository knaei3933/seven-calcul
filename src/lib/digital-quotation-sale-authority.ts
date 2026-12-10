import type { AuthenticatedUser } from "./api-auth";
import { canManageDigitalFilmPrices } from "./digital-film-authority";
import { matchesIssuedDigitalQuotationSale, readDigitalQuotationSale } from "./digital-quotation-sale";
import { canPerformOwnerWorkflowAction } from "./quotation-access";
import type { QuotationRecordInput } from "./quotation-shared";
import { getQuotationByNumber, getQuotationPdfDownloadMeta, isQuotationValidityExpired } from "./quotation-store";

async function getIssuedDigitalSale(resultHash: string, revisionOf: unknown, user: AuthenticatedUser) {
  if (typeof revisionOf !== "string" || !revisionOf.trim()) return null;
  const original = await getQuotationByNumber(revisionOf.trim());
  if (!original || original.payload.printingMethod !== "digital" || original.resultHash !== resultHash
    || !canPerformOwnerWorkflowAction(user, original) || !(await getQuotationPdfDownloadMeta(original.id))) return null;
  return original;
}

export async function getReusableDigitalQuotationSale(input: QuotationRecordInput, revisionOf: string, user: AuthenticatedUser) {
  const original = await getIssuedDigitalSale(input.resultHash, revisionOf, user);
  if (!original) return null;
  const validUntil = original.validUntil.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(validUntil) || isQuotationValidityExpired(validUntil)
    || input.validUntil > validUntil || isQuotationValidityExpired(input.validUntil)
    || !matchesIssuedDigitalQuotationSale(input, original)) return null;
  return original;
}

export async function readIssuableDigitalQuotationSale(
  input: unknown,
  resultHash: string,
  revisionOf: unknown,
  user: AuthenticatedUser,
) {
  const sale = readDigitalQuotationSale(input);
  if (sale || !canManageDigitalFilmPrices(user)) return sale;
  const original = await getIssuedDigitalSale(resultHash, revisionOf, user);
  return original ? readDigitalQuotationSale(input, original) : null;
}
