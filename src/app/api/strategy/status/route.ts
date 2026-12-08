import { NextResponse } from "next/server";
import { readBreakoutStates } from "@/lib/breakoutEngine";
import { readRegimeState } from "@/lib/marketRegime";
import { readShortlist } from "@/lib/stockScanner";

export async function GET() {
  try {
    const [regime, shortlist, breakoutStates] = await Promise.all([
      readRegimeState(),
      readShortlist(),
      readBreakoutStates(),
    ]);

    return NextResponse.json({
      status: "ok",
      data: {
        regime,
        shortlistCount: shortlist.length,
        shortlist,
        breakoutStates,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to load strategy status.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
