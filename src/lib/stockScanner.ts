import { logger, errorFields, decisionLog } from "./logger";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  calculateEMA,
  calculateRSI,
  type Candle,
} from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { getNifty500Universe, getRestrictedCorporateEventSymbols } from "./universe";

const DATA_DIR = path.join(process.cwd(), "data");
const SHORTLIST_FILE = path.join(DATA_DIR, "shortlist.json");

export type ShortlistedStock = {
  tradingsymbol: string;
  instrument_token: number;
  close: number;
  resistance20d: number;
  score: number;
  rsi14: number;
  relVolume: number;
  avgTurnoverCr: number;
  scannedAt: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readShortlist(): Promise<ShortlistedStock[]> {
  try {
    const raw = await readFile(SHORTLIST_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ShortlistedStock[]) : [];
  } catch {
    return [];
  }
}

async function writeShortlist(stocks: ShortlistedStock[]): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${SHORTLIST_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(stocks, null, 2), "utf8");
    await rename(tempFile, SHORTLIST_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

function scoreStock(params: {
  close: number;
  ema20: number;
  ema50: number;
  ema200: number;
  resistance20d: number;
  relVolume: number;
  rsi14: number;
  avgTurnoverCr: number;
}): number {
  const { close, ema20, ema50, ema200, resistance20d, relVolume, rsi14, avgTurnoverCr } = params;

  // 1. Trend strength (25%)
  const spread20_50 = Math.min(1, Math.max(0, (ema20 - ema50) / ema50 / 0.08));
  const spread50_200 = Math.min(1, Math.max(0, (ema50 - ema200) / ema200 / 0.12));
  const trendScore = ((spread20_50 + spread50_200) / 2) * 25;

  // 2. Breakout quality (25%) — proximity to 20-day resistance
  const distToRes = Math.abs(resistance20d - close) / resistance20d;
  const breakoutScore = Math.max(0, 1 - distToRes / 0.05) * 25;

  // 3. Volume strength (15%)
  const volScore = Math.min(1, (relVolume - 1) / 1.5) * 15;

  // 4. Market alignment (15%) — full points when regime is bullish
  const alignmentScore = 15;

  // 5. Momentum (10%) — RSI 50-70 sweet spot around 60
  const rsiDist = Math.abs(rsi14 - 60) / 10;
  const momentumScore = Math.max(0, 1 - rsiDist) * 10;

  // 6. Liquidity (10%) — ₹10 Cr to ₹100 Cr+
  const liquidityScore = Math.min(1, avgTurnoverCr / 100) * 10;

  return +(
    trendScore +
    breakoutScore +
    volScore +
    alignmentScore +
    momentumScore +
    liquidityScore
  ).toFixed(2);
}

/**
 * Scans NIFTY 500 daily candles (rate-limited ~3 req/sec), ranks eligible
 * stocks by weighted score, and persists the Top 20 to data/shortlist.json.
 */
export async function runPreMarketScanner(): Promise<ShortlistedStock[]> {
  const universe = await getNifty500Universe();
  const restricted = await getRestrictedCorporateEventSymbols();
  const candidates: ShortlistedStock[] = [];

  const to = new Date();
  const from = new Date(to.getTime() - 365 * 24 * 60 * 60 * 1000); // ~250+ trading days

  const decisions = decisionLog("Scanner");
  for (const inst of universe) {
    if (restricted.has(inst.tradingsymbol)) {
      decisions.skip(inst.tradingsymbol, "restricted");
      continue;
    }

    try {
      const raw = await withKiteRetry((kc) =>
        kc.getHistoricalData(inst.instrument_token, "day", from, to),
      );
      // Respect Kite Connect's ~3 req/sec historical data rate limit
      await sleep(350);

      const daily: Candle[] = raw.map((c) => ({
        date: c.date,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));

      if (daily.length < 210) {
        decisions.skip(inst.tradingsymbol, "history");
        continue;
      }

      const closes = daily.map((c) => c.close);
      const lastIdx = daily.length - 1;
      const close = closes[lastIdx];

      // Filter 1: Stock price between ₹50 and ₹2,000
      if (close < 50 || close > 2000) {
        decisions.skip(inst.tradingsymbol, "price");
        continue;
      }

      // Filter 3 & 4: Average daily turnover >= ₹10 crore over 20 sessions
      const last20 = daily.slice(-20);
      const avgTurnover =
        last20.reduce((sum, c) => sum + c.close * c.volume, 0) / last20.length;
      const avgTurnoverCr = avgTurnover / 1e7;
      if (avgTurnoverCr < 10) {
        decisions.skip(inst.tradingsymbol, "turnover");
        continue;
      }

      // Filter 5: Daily price trend Close > EMA20 > EMA50 > EMA200
      const ema20Arr = calculateEMA(closes, 20);
      const ema50Arr = calculateEMA(closes, 50);
      const ema200Arr = calculateEMA(closes, 200);
      const ema20 = ema20Arr[lastIdx];
      const ema50 = ema50Arr[lastIdx];
      const ema200 = ema200Arr[lastIdx];
      if (!(close > ema20 && ema20 > ema50 && ema50 > ema200)) {
        decisions.skip(inst.tradingsymbol, "trend");
        continue;
      }

      // Filter 3: Daily RSI(14) 45-75
      const rsiArr = calculateRSI(closes, 14);
      const rsi14 = rsiArr[lastIdx];
      if (Number.isNaN(rsi14) || rsi14 < 45 || rsi14 > 75) {
        decisions.skip(inst.tradingsymbol, "rsi");
        continue;
      }

      // Filter 4: Relative volume >= 1.0x
      const avgVol20 = last20.reduce((sum, c) => sum + c.volume, 0) / last20.length;
      const relVolume = avgVol20 > 0 ? daily[lastIdx].volume / avgVol20 : 0;
      if (relVolume < 1.0) {
        decisions.skip(inst.tradingsymbol, "volume");
        continue;
      }

      // Resistance = Highest high of previous 20 completed daily candles
      const resistance20d = Math.max(...last20.map((c) => c.high));

      const score = scoreStock({
        close,
        ema20,
        ema50,
        ema200,
        resistance20d,
        relVolume,
        rsi14,
        avgTurnoverCr,
      });

      candidates.push({
        tradingsymbol: inst.tradingsymbol,
        instrument_token: inst.instrument_token,
        close: +close.toFixed(2),
        resistance20d: +resistance20d.toFixed(2),
        score,
        rsi14: +rsi14.toFixed(2),
        relVolume: +relVolume.toFixed(2),
        avgTurnoverCr: +avgTurnoverCr.toFixed(2),
        scannedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.warn("Scanner", "SYMBOL_SCAN_FAILED", { symbol: inst.tradingsymbol, ...errorFields(err) });
    }
  }

  decisions.report();
  const top20 = candidates.sort((a, b) => b.score - a.score).slice(0, 20);
  await writeShortlist(top20);
  logger.info("Scanner", "SHORTLIST_SAVED", { scanned: universe.length, qualified: candidates.length, symbols: top20.map(stock => stock.tradingsymbol) });
  return top20;
}
