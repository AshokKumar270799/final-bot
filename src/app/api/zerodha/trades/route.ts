import { NextResponse } from "next/server";
import { readLocalTrades } from "@/lib/tradeStore";

export async function GET() {
  try {
    const trades = await readLocalTrades();
    return NextResponse.json({
      status: "ok",
      data: trades,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to read local trade history.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
