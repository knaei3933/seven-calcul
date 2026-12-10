import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/api-auth";
import { canManageDigitalFilmPrices, signDigitalSalePriceApproval } from "@/lib/digital-film-authority";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: "authentication_required" }, { status: 401 });
    if (!canManageDigitalFilmPrices(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    const body = await request.json() as Record<string, unknown>;
    const resultHash = body.resultHash;
    const amountFields = ["pricePerPiece", "subtotal", "tax", "grandTotal"] as const;
    if (typeof resultHash !== "string" || !/^[a-f0-9]{64}$/.test(resultHash)
      || amountFields.some((field) => typeof body[field] !== "string"
        || !(typeof body[field] === "string" && body[field].trim() !== "")
        || !Number.isFinite(Number(body[field])) || Number(body[field]) < 0)) {
      return NextResponse.json({ error: "invalid_sale_price_approval" }, { status: 400 });
    }
    const sale = Object.fromEntries(amountFields.map((field) => [field, body[field] as string])) as {
      pricePerPiece: string;
      subtotal: string;
      tax: string;
      grandTotal: string;
    };
    const approval = signDigitalSalePriceApproval(user, resultHash, sale);
    if (!approval) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    return NextResponse.json({ approval });
  } catch {
    return NextResponse.json({ error: "sale_price_approval_failed" }, { status: 500 });
  }
}
