import { NextResponse } from "next/server";
import { withKiteRetry } from "@/lib/kiteAuth";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawSymbols = searchParams.get("symbols") ?? searchParams.get("symbol") ?? "";

  const instruments = rawSymbols
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (instruments.length === 0) {
    return NextResponse.json(
      {
        status: "error",
        message: "Provide at least one instrument via ?symbols=NSE:INFY,NSE:RELIANCE",
      },
      { status: 400 },
    );
  }

  try {
    const quotes = await withKiteRetry((kc) => kc.getQuote(instruments));
    return NextResponse.json({
      status: "ok",
      data: quotes,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to fetch stock quotes.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
