import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/api-auth";
import { canManageDigitalFilmPrices, signDigitalSalePriceApproval } from "@/lib/digital-film-authority";
import { readIssuableDigitalQuotationSale } from "@/lib/digital-quotation-sale-authority";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });
    if (!canManageDigitalFilmPrices(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    const body = await request.json().catch(() => null) as { resultHash?: unknown; revisionOf?: unknown } | null;
    const resultHash = body?.resultHash;
    if (typeof resultHash !== "string" || !/^[a-f0-9]{64}$/.test(resultHash)) {
      return NextResponse.json({ error: "invalid_sale_price_approval" }, { status: 400 });
    }
    const sale = await readIssuableDigitalQuotationSale(body, resultHash, body?.revisionOf, user);
    if (!sale) return NextResponse.json({ error: "invalid_sale_price_approval" }, { status: 400 });
    const approval = signDigitalSalePriceApproval(user, resultHash, sale);
    if (!approval) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    return NextResponse.json({ approval });
  } catch {
    return NextResponse.json({ error: "sale_price_approval_failed" }, { status: 500 });
  }
}
