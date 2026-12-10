import type { AuthenticatedUser } from "./api-auth";
import { canManageDigitalFilmPrices } from "./digital-film-authority";
import { readDigitalQuotationSale } from "./digital-quotation-sale";
import { canPerformOwnerWorkflowAction } from "./quotation-access";
import { getQuotationByNumber, getQuotationPdfDownloadMeta } from "./quotation-store";

export async function readIssuableDigitalQuotationSale(
  input: unknown,
  resultHash: string,
  revisionOf: unknown,
  user: AuthenticatedUser,
) {
  const sale = readDigitalQuotationSale(input);
  if (sale || !canManageDigitalFilmPrices(user) || typeof revisionOf !== "string" || !revisionOf.trim()) return sale;

  const original = await getQuotationByNumber(revisionOf);
  if (!original || original.payload.printingMethod !== "digital" || original.resultHash !== resultHash
    || !canPerformOwnerWorkflowAction(user, original) || !(await getQuotationPdfDownloadMeta(original.id))) return null;
  return readDigitalQuotationSale(input, original);
}
