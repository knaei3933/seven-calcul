import { canMutateQuotation, canPerformOwnerWorkflowAction, type QuotationActor } from "./quotation-access";
import { GRAVURE_MASTER_CALCULATION_VERSION } from "./constants";
import { getQuotationByNumber, getQuotationPdfDownloadMeta } from "./quotation-store";

export async function getIssuedGravureQuotation(quotationNumber: string, actor: QuotationActor) {
  const record = await getQuotationByNumber(quotationNumber);
  if (!record) return null;
  const authorized = canMutateQuotation(actor, record) || canPerformOwnerWorkflowAction(actor, record);
  const isGravureRecord = record.payload.printingMethod === "gravure"
    || record.calculationVersion === GRAVURE_MASTER_CALCULATION_VERSION;
  if (!authorized || !isGravureRecord) return null;
  const pdf = await getQuotationPdfDownloadMeta(record.id);
  return pdf ? { record, issuedAt: pdf.uploadedAt ?? record.createdAt } : null;
}
