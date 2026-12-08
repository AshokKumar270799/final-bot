import { NextResponse } from "next/server";
import { withKiteRetry } from "@/lib/kiteAuth";

type MarginSegment = {
  net?: number;
  available?: { cash?: number; live_balance?: number };
  utilised?: { debits?: number };
};

export async function GET() {
  try {
    const raw = await withKiteRetry((kc) => kc.getMargins("equity"));
    const equity = (raw as { equity?: MarginSegment }).equity ?? (raw as unknown as MarginSegment);

    return NextResponse.json({
      status: "ok",
      data: {
        net: equity.net ?? 0,
        available_cash: equity.available?.cash ?? 0,
        live_balance: equity.available?.live_balance ?? 0,
        utilised_debits: equity.utilised?.debits ?? 0,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to fetch account balance.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
