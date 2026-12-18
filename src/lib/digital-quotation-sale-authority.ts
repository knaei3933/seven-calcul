import type { AuthenticatedUser } from "./api-auth";
import { canManageDigitalFilmPrices } from "./digital-film-authority";
import { matchesIssuedDigitalQuotationSale, readDigitalQuotationSale } from "./digital-quotation-sale";
import {
  canActForQuoteOwner,
  canMutateQuotation,
  canPerformOwnerWorkflowAction,
  isMasterQuotationAdmin,
} from "./quotation-access";
import type { QuotationRecord, QuotationRecordInput } from "./quotation-shared";
import {
  canReuseQuotationValidity,
  getQuotationByNumber,
  getQuotationPdfDownloadMeta,
  isQuotationValidityExpired,
} from "./quotation-store";

async function getIssuedDigitalSale(resultHash: string, revisionOf: unknown, user: AuthenticatedUser) {
  if (typeof revisionOf !== "string" || !revisionOf.trim()) return null;
  const original = await getQuotationByNumber(revisionOf.trim());
  if (!original || original.payload.printingMethod !== "digital" || original.resultHash !== resultHash
    || !canPerformOwnerWorkflowAction(user, original) || !(await getQuotationPdfDownloadMeta(original.id))) return null;
  return original;
}

export async function getReusableDigitalQuotationSale(input: QuotationRecordInput, revisionOf: string, user: AuthenticatedUser) {
  const original = await getIssuedDigitalSale(input.resultHash, revisionOf, user);
  if (!original || !canReuseQuotationValidity(input, original.validUntil)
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

/** 유효기한이 지난 자기 회사 발행본의 개정인지(거절은 그대로, 안내 문구만 구분한다). */
export async function isExpiredIssuedDigitalOriginal(originalRecord: QuotationRecord | null, user: AuthenticatedUser) {
  return Boolean(originalRecord && originalRecord.payload.printingMethod === "digital"
    && isQuotationValidityExpired(originalRecord.validUntil)
    && canPerformOwnerWorkflowAction(user, originalRecord)
    && await getQuotationPdfDownloadMeta(originalRecord.id));
}

/**
 * 판매가를 조정한 발행자가 소속 회사 발행 권한이 있으면 서버가 발행 시점에
 * 그 사용자 이름으로 승인 서명을 발급하게 한다(오너 요구: 727 계정도 /quote 에서
 * 판매가를 자유롭게 조정해 발행). 권한 판정은 기존 함수를 재사용한다.
 *
 * - 마스터 관리자: 기존 승인 권한 그대로 통과.
 * - 같은 견적 번호 재발행: POST 발행 권한과 동일한 canMutateQuotation(내구 소유 회사 기준).
 * - revisionOf: 원본이 「발행본(PDF 있음)」이고 유효기한 범위 보존(4048dbb 규칙)을
 *   지키며 소유자 워크플로 권한(getIssuedDigitalSale 재사용 경로와 동일 함수)이 있을 때만.
 * - 새 견적: 저장 규칙상 충전 견적은 모두 S7(세븐) 소유이므로 세븐 소속 발행자만.
 *
 * 서명은 resultHash(서버 재계산 검증済)·판매 값·발행자 신원에 묶이므로 요청 위조나
 * 다른 회사 견적 재사용은 불가능하다.
 */
export async function canSelfApproveDigitalQuotationSale(
  input: QuotationRecordInput,
  revisionOf: string,
  originalRecord: QuotationRecord | null,
  user: AuthenticatedUser,
  existing: Pick<QuotationRecord, "id" | "ownerDomain" | "createdBy"> | null,
): Promise<boolean> {
  if (isMasterQuotationAdmin(user)) return true;
  if (existing) return canMutateQuotation(user, existing);
  if (revisionOf) {
    if (!originalRecord || originalRecord.payload.printingMethod !== "digital") return false;
    if (!canReuseQuotationValidity(input, originalRecord.validUntil)) return false;
    if (!canPerformOwnerWorkflowAction(user, originalRecord)) return false;
    return Boolean(await getQuotationPdfDownloadMeta(originalRecord.id));
  }
  return canActForQuoteOwner(user.email, "seven");
}
