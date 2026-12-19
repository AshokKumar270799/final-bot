import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { getIstDateString } from "@/lib/marketCalendar";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const date = searchParams.get("date") ?? getIstDateString();
  const limit = Math.min(500, Math.max(1, Number(searchParams.get("limit") ?? 100)));
  const file = path.join(process.cwd(), "logs", `bot-${date}.log`);

  try {
    const raw = await readFile(file, "utf8");
    const lines = raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return { raw: line };
        }
      });

    return NextResponse.json({ status: "ok", date, count: lines.length, data: lines });
  } catch {
    return NextResponse.json({ status: "ok", date, count: 0, data: [] });
  }
}
