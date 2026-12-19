import { logger, errorFields } from "./logger";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import axios from "axios";
import { withKiteRetry } from "./kiteAuth";
import { getNseInstrumentMap } from "./universe";

const DATA_DIR = path.join(process.cwd(), "data");
const HOLIDAYS_FILE = path.join(DATA_DIR, "holidays.json");

let cachedClosedDate: string | null = null;

export function getIstDateString(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function isWeekendIST(date = new Date()): boolean {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
  }).format(date);
  return weekday === "Sat" || weekday === "Sun";
}

export async function readHolidays(): Promise<Set<string>> {
  try {
    const raw = await readFile(HOLIDAYS_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((d) => String(d).trim()));
  } catch {
    return new Set();
  }
}

async function writeHolidays(dates: Set<string>): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${HOLIDAYS_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const sorted = Array.from(dates).sort();
    await writeFile(tempFile, JSON.stringify(sorted, null, 2), "utf8");
    await rename(tempFile, HOLIDAYS_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

/**
 * Layer 1: Attempts to fetch NSE's equity trading holiday list and cache it in data/holidays.json.
 * Failsafe: keeps existing cached holidays if NSE blocks or times out.
 */
export async function refreshHolidaysFromNse(): Promise<void> {
  try {
    const res = await axios.get("https://www.nseindia.com/api/holiday-master?type=trading", {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json",
      },
      timeout: 8000,
    });

    const cmHolidays = res.data?.CM;
    if (!Array.isArray(cmHolidays)) return;

    const existing = await readHolidays();
    for (const item of cmHolidays) {
      if (typeof item?.tradingDate === "string") {
        const parsed = new Date(item.tradingDate);
        if (!Number.isNaN(parsed.getTime())) {
          existing.add(getIstDateString(parsed));
        }
      }
    }

    await writeHolidays(existing);
    logger.info("Calendar", "HOLIDAYS_SYNCED", { count: existing.size });
  } catch (err) {
    logger.warn("Calendar", "HOLIDAY_SYNC_FAILED_USING_LOCAL_DATA", errorFields(err));
  }
}

/**
 * Layer 2: Live check at 9:16 AM IST — verifies NIFTY 50 has a 15-minute candle for today.
 * If not, marks today as a market holiday so the bot stands down for the rest of the day.
 */
export async function verifyMarketOpenToday(): Promise<boolean> {
  if (isWeekendIST()) {
    return false;
  }

  const today = getIstDateString();
  const holidays = await readHolidays();
  if (holidays.has(today) || cachedClosedDate === today) {
    return false;
  }

  try {
    const nseMap = await getNseInstrumentMap();
    const niftyToken = nseMap.get("NIFTY 50") ?? 256265;
    const to = new Date();
    const from = new Date(to.getTime() - 2 * 24 * 60 * 60 * 1000);

    const candles = await withKiteRetry((kc) =>
      kc.getHistoricalData(niftyToken, "15minute", from, to),
    );

    const hasTodayCandle = candles.some(
      (c) => getIstDateString(new Date(c.date)) === today,
    );

    if (!hasTodayCandle) {
      cachedClosedDate = today;
      holidays.add(today);
      await writeHolidays(holidays);
      logger.warn("Calendar", "NO_CANDLE_MARKED_HOLIDAY", { date: today });
      return false;
    }

    return true;
  } catch (err) {
    logger.error("Calendar", "MARKET_CHECK_FAILED_ASSUMING_OPEN", errorFields(err));
    return true;
  }
}

export async function isTradingDayIST(date = new Date()): Promise<boolean> {
  if (isWeekendIST(date)) {
    return false;
  }
  const dayStr = getIstDateString(date);
  if (cachedClosedDate === dayStr) {
    return false;
  }
  const holidays = await readHolidays();
  return !holidays.has(dayStr);
}

export async function countTradingDaysBetween(startIso: string, end = new Date()): Promise<number> {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return 0;

  const holidays = await readHolidays();
  let count = 0;
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const endUtc = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());

  while (cursor.getTime() < endUtc) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6 && !holidays.has(getIstDateString(cursor))) {
      count += 1;
    }
  }

  return count;
}
