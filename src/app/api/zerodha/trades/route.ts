import { NextResponse } from "next/server";
import {
  readLocalIntradayTrades,
  readLocalOptionTrades,
  readLocalTrades,
} from "@/lib/tradeStore";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const type = searchParams.get("type");

  try {
    const trades =
      type === "intraday"
        ? await readLocalIntradayTrades()
        : type === "option"
          ? await readLocalOptionTrades()
          : await readLocalTrades();
    return NextResponse.json({
      status: "ok",
      data: trades,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to read local trade history.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
