import { NextResponse } from "next/server";
import { calculatePouchCost, type CostResult } from "@/lib/calculation";
import { QuotationValidationError } from "@/lib/digital-film";
import { getSessionUser } from "@/lib/api-auth";
import { parseDecimal } from "@/lib/decimal";
import { digitalFilmPricesHash, signDigitalFilmPriceApproval } from "@/lib/digital-film-authority";
import { resolveCurrentFilmUnitPrices } from "@/lib/film-price-store";
import { getIssuedGravureQuotation } from "@/lib/gravure-quotation-revision";
import { GRAVURE_MASTER_CALCULATION_VERSION } from "@/lib/constants";
import type { CostParameters } from "@/lib/types";
import {
  assertDurableGravureDatabase,
  buildPublicProjection,
  getGravureSnapshot,
  GravureDurableDatabaseRequiredError,
  GravureInfrastructureError,
  GRAVURE_SNAPSHOT_ISSUANCE_DISABLED_ERROR,
  isGravureSnapshotIssuanceEnabled,
  resolveGravureMasters,
  saveGravureSnapshot,
  sha256Canonical,
  tokyoDate,
  verifyGravureSnapshot,
  type ReturnedPublicProjection,
  type SnapshotPublicMetadata,
} from "@/lib/gravure-price-store";
import { GravureValidationError } from "@/lib/gravure-price-store";
import { defaultGravureYSupplierRows } from "@/lib/sasche-gravure";

export const runtime = "nodejs";

function isGravureCalculation(input: Record<string, unknown>): boolean {
  if (input.printingMethod === "gravure") return true;
  // An empty digital recommendation request remains on the legacy digital
  // path. Once a Y/K candidate has actually been selected, server snapshot
  // authority is required even though the simulator's input basis is digital.
  const selectedCandidateId = input.selectedCandidateId;
  return input.recommendationMode === true
    && typeof selectedCandidateId === "string"
    && /^(?:Y|K)-/.test(selectedCandidateId);
}

function rejectClientPricingAuthority(input: Record<string, unknown>): void {
  const forbidden = ["gravureYRows", "ySupplierRows", "pricingSnapshot", "publicProjectionHash", "pricingSnapshotSha256", "fullAugmentedCalculationRequest"];
  if (forbidden.some((field) => Object.hasOwn(input, field))) {
    throw new GravureValidationError("client_pricing_authority_rejected");
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  let gravureRequest = false;
  let recommendationMasterUnavailable = false;
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });
    let input = (await request.json()) as Record<string, unknown>;
    if (input?.revisionOf != null) {
      gravureRequest = true;
      const { revisionOf, targetMargin } = input;
      const margin = parseDecimal(targetMargin);
      if (typeof revisionOf !== "string" || !revisionOf.trim() || !margin?.gt(0) || !margin.lt(1)) {
        return NextResponse.json({ error: "invalid_request" }, { status: 400 });
      }
      const original = await getIssuedGravureQuotation(revisionOf, user);
      const reference = original?.record.payload.pricingSnapshot as { id?: unknown; sha256?: unknown } | undefined;
      const stored = typeof reference?.id === "string" ? await getGravureSnapshot(reference.id) : null;
      if (!stored || stored.snapshotSha256 !== reference?.sha256 || stored.calculationResultSha256 !== original?.record.resultHash) {
        return NextResponse.json({ error: "gravure_revision_original_not_found" }, { status: 409 });
      }
      verifyGravureSnapshot(stored);
      const { gravureYRows: _storedYRows, parameters: storedParameters, ...saved } = stored.fullAugmentedCalculationRequest;
      const { filmUnitPrices: _storedFilmPrices, ...parameters } = storedParameters ?? {};
      const marginField = saved.selectedCandidateId ? "selectedCandidateTargetMargins" : "targetMargins";
      const margins = saved[marginField] ?? saved.targetMargins ?? [];
      input = { ...saved, parameters };
      if (!margins.some((rate) => margin.eq(rate))) input[marginField] = [...margins, margin.toString()];
    }
    if (!input?.spec || !input?.quantity || !input?.printingMethod) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    gravureRequest = isGravureCalculation(input);
    const recommendationRequest = input.recommendationMode === true;
    if (recommendationRequest) rejectClientPricingAuthority(input);
    if (gravureRequest) {
      if (!isGravureSnapshotIssuanceEnabled()) throw new Error(GRAVURE_SNAPSHOT_ISSUANCE_DISABLED_ERROR);
      // Y/K are durable production data. Unlike legacy digital pricing, they
      // must never fall back to per-instance SQLite in production.
      assertDurableGravureDatabase();
    }

    if (recommendationRequest) {
      // Initial digital recommendations still expose D/K/Y candidates. The Y
      // cards must be built from the current durable master, not from the
      // legacy fallback matrix. Otherwise the card price changes on selection.
      try {
        const recommendationAsOf = tokyoDate();
        const recommendationMasters = await resolveGravureMasters(recommendationAsOf);
        const { defaultGravureRollParameters: recommendationRollParameters } = await import("@/lib/gravure-roll");
        input.gravureParameters = recommendationMasters.kSet?.derived ?? recommendationRollParameters();
        input.gravureYRows = recommendationMasters.yRows;
      } catch (error) {
        // Local/test environments may intentionally use the legacy matrix.
        // Production must never silently fall back because durable master data
        // is the authority for Y/K candidates.
        if (process.env.VERCEL === "1" || process.env.NODE_ENV === "production") throw error;
        recommendationMasterUnavailable = true;
        const { defaultGravureRollParameters: fallbackRollParameters } = await import("@/lib/gravure-roll");
        input.gravureParameters = fallbackRollParameters();
        input.gravureYRows = defaultGravureYSupplierRows();
      }
    }

    // 手入力での試算は可能。発行に使える承認は原反マスター管理者の計算に限る。
    const masterPrices = await resolveCurrentFilmUnitPrices();
    const parameters = (input.parameters ?? {}) as Partial<CostParameters>;
    const digitalValues = parameters.filmUnitPrices ?? masterPrices;
    const pricesHash = digitalFilmPricesHash(digitalValues);
    if (!pricesHash) throw new QuotationValidationError("invalid_film_unit_prices");
    const masterHash = digitalFilmPricesHash(masterPrices);
    input.parameters = { ...parameters, filmUnitPrices: digitalValues };
    const approveDigitalPrices = (result: CostResult) => {
      if (result.printingMethod === "digital" && masterHash && pricesHash !== masterHash) {
        result.audit.digitalFilmPriceApproval = signDigitalFilmPriceApproval(
          user, result.audit.resultJsonSha256, pricesHash, masterHash,
        );
      }
    };

    if (!gravureRequest || recommendationMasterUnavailable) {
      const result = calculatePouchCost(input as never);
      const originalResult = input.selectedCandidateId
        ? calculatePouchCost({ ...(input as object), selectedCandidateId: "" } as never)
        : result;
      approveDigitalPrices(result);
      if (originalResult !== result) approveDigitalPrices(originalResult);
      return NextResponse.json({ result, originalResult, candidates: result.recommendationCandidates ?? [] });
    }

    const asOf = tokyoDate();
    const resolved = await resolveGravureMasters(asOf);
    // Simulator K inputs are superseded by the one active source set. With no
    // active set, the exact current derived defaults remain the fallback.
    const { defaultGravureRollParameters } = await import("@/lib/gravure-roll");
    input.gravureParameters = resolved.kSet?.derived ?? defaultGravureRollParameters();
    input.gravureYRows = resolved.yRows;

    const augmentedRequest = structuredClone(input);
    const result = calculatePouchCost(augmentedRequest as never);
    const originalResult = input.selectedCandidateId
      ? calculatePouchCost({ ...augmentedRequest, selectedCandidateId: "" } as never)
      : result;
    approveDigitalPrices(result);
    if (originalResult !== result) approveDigitalPrices(originalResult);
    // Selecting D from a gravure-basis comparison replays durable-master
    // candidate data, but the selected result itself is legacy digital. It has
    // no gravure snapshot to sign and must not fail the snapshot audit below.
    if (result.printingMethod === "digital") {
      return NextResponse.json({
        result,
        originalResult,
        candidates: result.recommendationCandidates ?? [],
      });
    }
    const snapshot = await saveGravureSnapshot({
      asOf,
      digitalValues,
      resolved,
      request: augmentedRequest as never,
      result,
      createdBy: user.email,
    });
    const metadata: SnapshotPublicMetadata = {
      id: snapshot.id,
      sha256: snapshot.snapshotSha256,
      resolverVersion: snapshot.resolverVersion,
      asOf: snapshot.asOf,
      view: "redacted",
    };
    const publicProjection = snapshot.canonicalPublicProjection;
    const returnedProjection: ReturnedPublicProjection = {
      ...publicProjection,
      publicProjectionHash: sha256Canonical(publicProjection),
    };
    if (publicProjection.pricingSnapshot.sha256 !== snapshot.snapshotSha256
      || returnedProjection.publicProjectionHash !== snapshot.publicProjectionSha256
      || result.audit.calculationVersion !== GRAVURE_MASTER_CALCULATION_VERSION) {
      return NextResponse.json({ error: "pricing_snapshot_invalid" }, { status: 500 });
    }

    // Product decision: every signed-in simulator user follows the same full
    // result flow. The snapshot and returned projection remain authoritative
    // for issuance, but candidate selection no longer branches by account.
    return NextResponse.json({
      result,
      originalResult,
      candidates: result.recommendationCandidates ?? [],
      calculationRequest: snapshot.fullAugmentedCalculationRequest,
      pricingSnapshot: metadata,
      returnedProjection,
    });
  } catch (error) {
    if (error instanceof GravureDurableDatabaseRequiredError) {
      return NextResponse.json({ error: "gravure_master_unavailable" }, { status: 503 });
    }
    if (error instanceof GravureValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof GravureInfrastructureError) {
      return NextResponse.json({ error: "gravure_master_unavailable" }, { status: 503 });
    }
    if (gravureRequest && error instanceof Error && error.message === GRAVURE_SNAPSHOT_ISSUANCE_DISABLED_ERROR) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    if (gravureRequest && /ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection|terminate|database/i.test(error instanceof Error ? error.message : String(error))) {
      return NextResponse.json({ error: "gravure_master_unavailable" }, { status: 503 });
    }
    if (error instanceof QuotationValidationError) {
      return NextResponse.json({ error: error.code, digitalValidation: error.digitalValidation }, { status: 400 });
    }
    const code = error instanceof Error ? error.message : "calculation_failed";
    // Gravure failures are deliberately generic so master source values and
    // snapshot internals cannot leak through validation/error paths.
    if (gravureRequest) return NextResponse.json({ error: "gravure_calculation_invalid" }, { status: 400 });
    return NextResponse.json({ error: code }, { status: 400 });
  }
}
