import { NextResponse } from "next/server";
import { generateFreshAccessToken } from "@/lib/kiteAuth";

export async function POST() {
  try {
    await generateFreshAccessToken();
    return NextResponse.json({
      status: "ok",
      refreshedAt: new Date().toISOString(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Token refresh failed.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
