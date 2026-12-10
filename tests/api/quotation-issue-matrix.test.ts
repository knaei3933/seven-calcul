// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CalculationInput, CostResult } from "@/lib/calculation";
import { quotationRevisionPayload } from "@/lib/quotation-history";
import type { QuotationRecord } from "@/lib/quotation-shared";
import type { PouchSpec } from "@/lib/types";

const databaseDirectory = await mkdtemp(join(tmpdir(), "quotation-issue-matrix-"));
process.env.POUCH_QUOTATION_DB = join(databaseDirectory, "quotations.db");
process.env.ADMIN_EMAIL = "admin@matrix.test";
process.env.ADMIN_PASSWORD = "matrix-admin-password";
process.env.ADMIN_NAME = "Matrix Admin";
const { defaultParameters } = await import("@/lib/constants");
const { defaultGravureRollParameters } = await import("@/lib/gravure-roll");
const { buildQuotationDraft } = await import("@/lib/quotation-draft");
const { calculateAutomaticQuotation, GRAVURE_SALES_LINE_FIELDS } = await import("@/lib/quotation-pricing");
const { upsertFilmPrice } = await import("@/lib/film-price-store");
const { createGravureKMasterRow, defaultGravureKSource, tokyoDate } = await import("@/lib/gravure-price-store");
const { getQuotationByNumber, getQuotationPdfDownloadMeta, saveIssuedQuotation, saveQuotation } = await import("@/lib/quotation-store");
const { createUser, createSession } = await import("@/lib/auth-store");
const { POST: calculatePost } = await import("@/app/api/calculate/route");
const { POST: quotationPost } = await import("@/app/api/quotations/route");
const { DELETE: quotationDelete } = await import("@/app/api/quotations/[id]/route");
const { POST: quotationPdfPost } = await import("@/app/api/quotations/[id]/pdf/route");

const author = await createUser({
  email: "author@727.co.jp",
  name: "Matrix Author",
  password: "matrix-author-password",
  role: "user",
});
const session = await createSession(author.id);
const admin = await createUser({
  email: "approver@kanei-trade.co.jp",
  name: "Matrix Administrator",
  password: "matrix-approver-password",
  role: "admin",
});
const adminSession = await createSession(admin.id);

beforeAll(async () => {
  for (const [tier, price] of Object.entries({ "500": "380", "1000": "330", "1500": "300" })) {
    await upsertFilmPrice({ band: "lte570", tier, unitPriceYenPerM: price, effectiveFrom: "2020-01-01", memo: "" }, author.name);
  }
});

afterAll(async () => {
  await rm(databaseDirectory, { recursive: true, force: true });
});

const spec = {
  sizeKey: "tube-35x80",
  fillMlPerChamber: "10",
  connectedChambers: 1 as 1 | 2,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 2,
  bulkUnitPrice: "0",
  skuCount: 2,
  skuQuantities: ["50000", "50000"],
  skuNames: ["Serum", "Emulsion"],
  skuFillMlPerChamber: ["10", "20"],
  skuColorCounts: ["2", "3"],
} satisfies PouchSpec;
const baseRequest = {
  spec,
  quantity: "100000",
  printingMethod: "digital" as const,
  parameters: defaultParameters,
  gravureParameters: defaultGravureRollParameters(),
  targetMargins: ["0.3", "0.35"],
  recommendationMode: true,
  selectedCandidateId: "",
  selectedCandidateTargetMargins: ["0.3", "0.35"],
} satisfies CalculationInput;
const digitalSpec = {
  sizeKey: "tube-50x90",
  fillMlPerChamber: "3",
  connectedChambers: 1 as 1 | 2,
  fillingMethod: "hopper",
  fillingLanes: 4,
  isCustom: false,
  colorCount: 4,
  bulkUnitPrice: "0",
  skuCount: 1,
} satisfies PouchSpec;
const { filmUnitPrices: _masterFilmPrices, ...digitalParameters } = defaultParameters;
const digitalBaseRequest = {
  spec: digitalSpec,
  quantity: "50000",
  printingMethod: "digital" as const,
  parameters: digitalParameters,
  gravureParameters: defaultGravureRollParameters(),
  targetMargins: ["0.3", "0.35"],
  recommendationMode: true,
  selectedCandidateId: "",
  selectedCandidateTargetMargins: ["0.3", "0.35"],
} satisfies CalculationInput;

type MatrixCalculation = {
  result: CostResult;
  pricingSnapshot?: { id: string; sha256: string };
  returnedProjection?: Record<string, unknown>;
};

async function calculate(request: CalculationInput, token = session.token): Promise<MatrixCalculation> {
  const response = await calculatePost(new Request("http://localhost/api/calculate", {
    method: "POST",
    headers: { cookie: `pouch_session=${token}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  }));
  expect(response.status).toBe(200);
  return await response.json() as MatrixCalculation;
}

function issuanceRequest(body: unknown, token = session.token): Request {
  const formData = new FormData();
  formData.set("payload", JSON.stringify(body));
  formData.set("pdf", new Blob([new TextEncoder().encode("%PDF-atomic")], { type: "application/pdf" }), "matrix.pdf");
  return new Request("http://localhost/api/quotations", { method: "POST", body: formData, headers: { cookie: `pouch_session=${token}` } });
}

function quotationBody(
  number: string,
  result: CostResult,
  margin: string,
  draft?: ReturnType<typeof buildQuotationDraft>,
  calculation?: MatrixCalculation,
) {
  const quote = calculateAutomaticQuotation(result, margin)!;
  const salesLines = Object.fromEntries(GRAVURE_SALES_LINE_FIELDS.map(([field, key]) => [field, quote.display[key]]));
  return {
    quotationNumber: number,
    status: "draft" as const,
    issueDate: "2026-12-10",
    validUntil: "2099-01-09",
    customerName: "マトリックス株式会社",
    customerContact: "担当者",
    productName: "マトリックス",
    sizeSummary: `${result.connectedChambers}連`,
    quantity: result.quantity,
    fillingCostPerPiece: result.costPerPieceComponents.variableProcessing,
    filmCostPerPiece: result.costPerPieceComponents.film,
    filmMeterPrice: result.film.unitPrice,
    filmOrderLengthM: result.film.orderLengthM,
    targetMargin: margin,
    taxRatePercent: "10",
    pricePerPiece: quote.display.pricePerPiece,
    subtotal: quote.display.subtotal,
    tax: quote.display.tax,
    grandTotal: quote.display.grandTotal,
    deliveryDate: "別途相談",
    paymentTerms: "別途相談",
    notes: "matrix",
    calculationVersion: result.audit.calculationVersion,
    resultHash: result.audit.resultJsonSha256,
    payload: {
      customerPostalCode: "577-0051",
      customerTelephone: "06-1234-5678",
      customerAddress: "大阪府柏原市テスト1-1",
      customerEmail: "customer@matrix.test",
      printingMethod: result.printingMethod,
      quantity: result.quantity,
      filmOrderLengthM: result.film.orderLengthM,
      calculationFilmTotal: result.film.filmTotal,
      resultHash: result.audit.resultJsonSha256,
      ...salesLines,
      copperColorCount: draft ? (draft.copperColorCount ?? "0") : quote.display.copperColorCount,
      customQuantity: quote.display.customQuantity,
      setupQuantity: quote.setupQuantity.toString(),
      pricePerPieceDisplay: quote.display.pricePerPiece,
      subtotalDisplay: quote.display.subtotal,
      taxDisplay: quote.display.tax,
      grandTotalDisplay: quote.display.grandTotal,
      adjustmentDisplay: quote.display.adjustment,
      ...(calculation?.pricingSnapshot && calculation.returnedProjection ? {
        pricingSnapshot: {
          id: calculation.pricingSnapshot.id,
          sha256: calculation.pricingSnapshot.sha256,
          publicProjection: {
            ...calculation.returnedProjection,
            publicProjectionHash: (calculation.returnedProjection as { publicProjectionHash?: string }).publicProjectionHash,
          },
        },
      } : {}),
      ...(draft ? {
        calculationRequest: draft.calculationRequest,
        digitalFilmPriceApproval: draft.digitalFilmPriceApproval,
        purchaseOrder: draft.purchaseOrder,
        calculationChecklistSnapshot: draft.calculationChecklistSnapshot,
      } : {}),
    },
  };
}

function digitalDraft(result: CostResult, request: CalculationInput, margin: string) {
  return buildQuotationDraft(result, {
    quotationNumber: "",
    sourceHash: result.audit.resultJsonSha256,
    resultHash: result.audit.resultJsonSha256,
    widthMm: "50",
    lengthMm: "90",
    connected: String(result.connectedChambers),
    skuNames: ["Matrix"],
    targetMargin: margin,
    printingMethod: result.printingMethod,
    filmComposition: "PET12+AL7+PET12+LLDPE50",
    webWidthMm: 999,
    lanes: 4,
    pitchMm: "98",
    pitchAddMm: "8",
    prodMultiplier: 1,
    colorCount: 4,
    skus: [{
      name: "Matrix",
      quantity: result.quantity,
      fillMl: "3",
      colorCount: "4",
      webWidthMm: 888,
    }],
    parameters: defaultParameters,
    lossRate: defaultParameters.lossRate,
    bulkUnitPrice: "0",
    gravureParameters: defaultGravureRollParameters(),
    calculationRequest: request,
  });
}

describe.each([
  { label: "Seven user", prefix: "S7", token: session.token },
  { label: "Kanei administrator", prefix: "KT", token: adminSession.token },
])("$label D/K/Y quotation issue matrix", ({ label, prefix, token }) => {
  const combinations = (["D", "K", "Y"] as const).flatMap((route) =>
    ([1, 2] as const).flatMap((connectedChambers) =>
      ["0.3", "0.35"].map((margin) => ({ route, connectedChambers, margin }))));

  it.each(combinations)("issues and reissues an unedited $route/$connectedChambers/$margin quote", async ({ route, connectedChambers, margin }) => {
    const initialRequest: CalculationInput = {
      ...(route === "D" ? digitalBaseRequest : baseRequest),
      spec: { ...(route === "D" ? digitalSpec : spec), connectedChambers },
      parameters: digitalParameters,
    };
    const initial = await calculate(initialRequest, token);
    const candidate = initial.result.recommendationCandidates?.find((item) => item.route === route);
    expect(candidate, `${route} candidate`).toBeDefined();
    const selectedRequest = { ...initialRequest, selectedCandidateId: candidate!.id };
    const calculation = await calculate(selectedRequest, token);
    const result = calculation.result;
    const number = `${prefix}-MATRIX-${route}-${connectedChambers}-${margin.replace("0.", "")}`;
    const draft = route === "D" ? digitalDraft(result, selectedRequest, margin) : undefined;
    const body = quotationBody(number, result, margin, draft, calculation);
    const issued = await quotationPost(issuanceRequest(body, token));
    const issuedJson = await issued.json() as { error?: string; fields?: string[]; record?: QuotationRecord };
    expect(issued.status, `${label} ${issuedJson.error ?? ""} ${issuedJson.fields ?? ""}`).toBe(201);
    const original = issuedJson.record!;
    if (route === "D") {
      expect(original.payload).toMatchObject({ copperColorCount: "0", copperUnitDisplay: "0", copperAmountDisplay: "0" });
      expect(original.payload).not.toHaveProperty("digitalSalePricing");
    } else {
      expect(original.payload.pricingSnapshot).toBeDefined();
    }

    const restored = quotationRevisionPayload(original);
    const snapshot = original.payload.pricingSnapshot as {
      id: string; sha256: string; publicProjection: Record<string, unknown>; publicProjectionHash: string;
    } | undefined;
    if (snapshot) {
      const { id, sha256, publicProjection, publicProjectionHash } = snapshot;
      restored.pricingSnapshot = { id, sha256, publicProjection: { ...publicProjection, publicProjectionHash } };
    }
    const revision = {
      ...body,
      quotationNumber: `${number}-R`,
      payload: restored,
    };
    const reissued = await quotationPost(issuanceRequest(revision, token));
    const reissuedJson = await reissued.json() as { error?: string; fields?: string[]; record?: QuotationRecord };
    expect(reissued.status, `${label} ${reissuedJson.error ?? ""} ${reissuedJson.fields ?? ""}`).toBe(201);
    expect(reissuedJson.record).toMatchObject({
      validUntil: original.validUntil, subtotal: original.subtotal, grandTotal: original.grandTotal,
      payload: { revisionOf: original.quotationNumber },
    });
    if (route === "D") expect(reissuedJson.record?.payload).not.toHaveProperty("digitalSalePricing");
  });
});

async function selectedGravureRequest(supplyRoute: "K" | "Y" = "K"): Promise<CalculationInput> {
  const request = { ...baseRequest, parameters: digitalParameters };
  const { result } = await calculate(request);
  const candidate = result.recommendationCandidates?.find(({ route }) => route === supplyRoute);
  expect(candidate).toBeDefined();
  return { ...request, selectedCandidateId: candidate!.id };
}

async function issueGravureOriginal(number: string, calculation: MatrixCalculation): Promise<QuotationRecord> {
  const body = quotationBody(number, calculation.result, "0.3", undefined, calculation);
  const issued = await quotationPost(issuanceRequest(body));
  expect(issued.status).toBe(201);
  return (await issued.json()).record;
}

async function deleteIssuedQuotation(record: QuotationRecord): Promise<void> {
  const response = await quotationDelete(new Request(`http://localhost/api/quotations/${record.id}`, {
    method: "DELETE", headers: { cookie: `pouch_session=${session.token}` },
  }), { params: Promise.resolve({ id: String(record.id) }) });
  expect(response.status).toBe(200);
  expect(await getQuotationByNumber(record.quotationNumber)).toBeNull();
}

function attachLegacyPdf(recordId: number): Promise<Response> {
  const form = new FormData();
  form.set("pdf", new Blob(["%PDF-legacy"], { type: "application/pdf" }), "legacy.pdf");
  return quotationPdfPost(new Request(`http://localhost/api/quotations/${recordId}/pdf`, {
    method: "POST", headers: { cookie: `pouch_session=${session.token}` }, body: form,
  }), { params: Promise.resolve({ id: String(recordId) }) });
}

describe("gravure validity extension", () => {
  it.each(["K", "Y"] as const)("retains the original %s expiry when a draft reuses the same snapshot without a revision number", async (route) => {
    const calculation = await calculate(await selectedGravureRequest(route));
    const original = await issueGravureOriginal(`S7-${route}-DRAFT-ORIGINAL`, calculation);
    expect(original.payload.revisionOf).toBeUndefined();

    const unchanged = quotationBody(`S7-${route}-DRAFT-UNCHANGED`, calculation.result, "0.3", undefined, calculation);
    expect((await quotationPost(issuanceRequest(unchanged))).status).toBe(201);

    const extended = { ...unchanged, quotationNumber: `S7-${route}-DRAFT-EXTENDED`, validUntil: "2099-02-09" };
    const issued = await quotationPost(issuanceRequest(extended));
    expect(issued.status).toBe(409);
    await expect(issued.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
    expect(await getQuotationByNumber(extended.quotationNumber)).toBeNull();
  });

  it.each(["K", "Y"] as const)("keeps the first %s draft expiry after deleting all issued quotations", async (route) => {
    const calculation = await calculate(await selectedGravureRequest(route));
    const original = await issueGravureOriginal(`S7-${route}-DELETED-ORIGINAL`, calculation);
    const body = quotationBody(`S7-${route}-SHORTER`, calculation.result, "0.3", undefined, calculation);
    const shorter = await quotationPost(issuanceRequest({ ...body, validUntil: "2099-01-05" }));
    expect(shorter.status).toBe(201);
    await deleteIssuedQuotation(original);
    await deleteIssuedQuotation((await shorter.json()).record);

    const extended = { ...body, quotationNumber: `S7-${route}-DELETED-EXTENDED`, validUntil: "2099-01-10" };
    const rejected = await quotationPost(issuanceRequest(extended));
    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
    expect(await getQuotationByNumber(extended.quotationNumber)).toBeNull();
    expect((await quotationPost(issuanceRequest({ ...body, validUntil: original.validUntil }))).status).toBe(201);
  });

  it("retains the first expiry for an older separate PDF upload after its quotation is deleted", async () => {
    const calculation = await calculate(await selectedGravureRequest());
    const body = quotationBody("S7-K-LEGACY-UPLOAD", calculation.result, "0.3", undefined, calculation);
    const draft = await saveQuotation(body, author.id);
    const attached = await attachLegacyPdf(draft.id);
    expect(attached.status).toBe(200);
    await deleteIssuedQuotation(draft);

    const extended = { ...body, quotationNumber: "S7-K-LEGACY-UPLOAD-EXTENDED", validUntil: "2099-01-10" };
    const rejected = await quotationPost(issuanceRequest(extended));
    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
    expect(await getQuotationByNumber(extended.quotationNumber)).toBeNull();

    const longerDraft = await saveQuotation(extended, author.id);
    const rejectedUpload = await attachLegacyPdf(longerDraft.id);
    expect(rejectedUpload.status).toBe(409);
    await expect(rejectedUpload.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
    expect(await getQuotationPdfDownloadMeta(longerDraft.id)).toBeNull();
  });

  it("preserves an existing pre-upgrade cap when its first post-upgrade action is deletion", async () => {
    const calculation = await calculate(await selectedGravureRequest("Y"));
    const body = quotationBody("S7-Y-PRE-UPGRADE", calculation.result, "0.3", undefined, calculation);
    const { record: original } = await saveIssuedQuotation(body, author.id, author.role, Buffer.from("%PDF-legacy"), "old.pdf", null);
    await deleteIssuedQuotation(original);

    const extended = { ...body, quotationNumber: "S7-Y-PRE-UPGRADE-EXTENDED", validUntil: "2099-01-10" };
    const rejected = await quotationPost(issuanceRequest(extended));
    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
    expect(await getQuotationByNumber(extended.quotationNumber)).toBeNull();
  });

  it("rejects a revision whose original issuance cannot be found", async () => {
    const calculation = await calculate(await selectedGravureRequest());
    const body = quotationBody("S7-K-MISSING-ORIGINAL", calculation.result, "0.3", undefined, calculation);
    const issued = await quotationPost(issuanceRequest({
      ...body, payload: { ...body.payload, revisionOf: "S7-NOT-ISSUED" },
    }));
    expect(issued.status).toBe(409);
    await expect(issued.json()).resolves.toMatchObject({ error: "gravure_revision_original_not_found" });
  });

  it("allows a fresh current-master snapshot with an identical result hash to extend validity", async () => {
    const request = await selectedGravureRequest();
    const original = await issueGravureOriginal("S7-K-CURRENT-ORIGINAL", await calculate(request));
    const fresh = await calculate(request);
    expect(fresh.result.audit.resultJsonSha256).toBe(original.resultHash);
    expect(fresh.pricingSnapshot?.id).not.toBe((original.payload.pricingSnapshot as { id: string }).id);
    const body = quotationBody("S7-K-CURRENT-EXTENDED", fresh.result, "0.3", undefined, fresh);
    const issued = await quotationPost(issuanceRequest({
      ...body, validUntil: "2099-02-09", payload: { ...body.payload, revisionOf: original.quotationNumber },
    }));
    const json = await issued.json();
    expect(issued.status, json.error).toBe(201);
    expect(json).toMatchObject({ record: {
      resultHash: original.resultHash,
      validUntil: "2099-02-09",
      payload: { revisionOf: original.quotationNumber, pricingSnapshot: { id: fresh.pricingSnapshot?.id } },
    } });
  });

  it("recalculates a restored gravure revision from its issued snapshot and preserves the selected rate", async () => {
    const request = await selectedGravureRequest();
    const original = await issueGravureOriginal("S7-K-RECALCULATE-ORIGINAL", await calculate(request));
    const response = await calculatePost(new Request("http://localhost/api/calculate", {
      method: "POST",
      headers: { cookie: `pouch_session=${session.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revisionOf: original.quotationNumber, targetMargin: "0.3" }),
    }));
    expect(response.status).toBe(200);
    const fresh: MatrixCalculation = await response.json();
    expect(fresh.result.audit.resultJsonSha256).toBe(original.resultHash);
    expect(fresh.result.sellingPrices).toEqual(expect.arrayContaining([expect.objectContaining({ margin: "0.3" })]));
    expect(fresh.pricingSnapshot?.id).not.toBe((original.payload.pricingSnapshot as { id: string }).id);
  });

  it("rejects an extension after the master changes even if the stale snapshot has a different result hash", async () => {
    const request = await selectedGravureRequest();
    const original = await issueGravureOriginal("S7-K-STALE-ORIGINAL", await calculate(request));
    const stale = await calculate({ ...request, selectedCandidateTargetMargins: ["0.3", "0.35", "0.36"] });
    expect(stale.result.audit.resultJsonSha256).not.toBe(original.resultHash);
    await createGravureKMasterRow({
      effectiveFrom: tokyoDate(), source: { ...defaultGravureKSource(), petPriceKrwPerKg: "6200" },
    }, author.email);
    const body = quotationBody("S7-K-STALE-EXTENDED", stale.result, "0.3", undefined, stale);
    const issued = await quotationPost(issuanceRequest({
      ...body, validUntil: "2099-02-09", payload: { ...body.payload, revisionOf: original.quotationNumber },
    }));
    expect(issued.status).toBe(409);
    await expect(issued.json()).resolves.toMatchObject({ error: "historical_price_validity_mismatch" });
  });
});
