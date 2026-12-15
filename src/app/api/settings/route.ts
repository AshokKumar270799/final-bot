import { NextResponse } from "next/server";
import { readSettings, writeTradeSettings, type SwingSettings } from "@/lib/settingsStore";

export async function GET() {
  try {
    const settings = await readSettings();
    return NextResponse.json({ status: "ok", data: settings });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to read settings.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  let body: Partial<SwingSettings> & { mode?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { status: "error", message: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  const mode = body?.mode;
  if (!body || (mode !== undefined && mode !== "swing" && mode !== "intraday" && mode !== "option")) {
    return NextResponse.json(
      { status: "error", message: "Invalid settings mode." },
      { status: 400 },
    );
  }

  const slPercent = Number(body.slPercent);
  const tpPercent = Number(body.tpPercent);
  const tradeAmount = Number(body.tradeAmount);
  const maxDailyTrades = Number(body.maxDailyTrades);
  const maxOpenTrades = Number(body.maxOpenTrades);

  if (
    !Number.isFinite(slPercent) ||
    slPercent < 0 ||
    !Number.isFinite(tpPercent) ||
    tpPercent < 0 ||
    !Number.isFinite(tradeAmount) ||
    tradeAmount <= 0 ||
    !Number.isInteger(maxDailyTrades) ||
    maxDailyTrades <= 0 ||
    !Number.isInteger(maxOpenTrades) ||
    maxOpenTrades <= 0
  ) {
    return NextResponse.json(
      {
        status: "error",
        message: "All fields must be valid positive numbers (trade counts must be integers).",
      },
      { status: 400 },
    );
  }

  try {
    const updated = await writeTradeSettings(mode ?? "swing", {
      slPercent,
      tpPercent,
      tradeAmount,
      maxDailyTrades,
      maxOpenTrades,
    });
    return NextResponse.json({ status: "ok", data: updated });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save settings.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
