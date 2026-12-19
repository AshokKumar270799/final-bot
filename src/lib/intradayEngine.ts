import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { calculateADX, calculateEMA, calculateRSI, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { logger, logSubmission, errorFields, decisionLog } from "./logger";
import { calculateBoundedQuantity, getAvailableEquityBalance } from "./kiteBalance";
import { getIstDateString } from "./marketCalendar";
import { getConfirmedIntradayRegime } from "./marketRegime";
import { getPlrsAllocation } from "./plrsEngine";
import { readSettings } from "./settingsStore";
import { appendLocalIntradayTrade, readLocalIntradayTrades } from "./tradeStore";
import { getNifty500Universe, getRestrictedCorporateEventSymbols } from "./universe";

const DATA_DIR = path.join(process.cwd(), "data");
const INTRADAY_STATE_FILE = path.join(DATA_DIR, "intraday-state.json");
const INTRADAY_SETTINGS_FILE = path.join(DATA_DIR, "intraday-settings.json");

const RETEST_TOLERANCE = 0.0015; // 0.15%
const MAX_BREAKOUT_AGE = 6; // 6 completed 5m candles = 30 mins
const BREAKOUT_BUFFER_PCT = 0.001; // 0.1%

type OpeningRange = {
  orHigh: number;
  orLow: number;
  orWidthPct: number;
};

type IntradayBreakoutState = {
  direction: "BUY" | "SELL";
  referenceLevel: number;
  candlesSinceBreakout: number;
  entered: boolean;
};

type IntradayState = {
  date: string;
  openingRanges: Record<string, OpeningRange>;
  breakouts: Record<string, IntradayBreakoutState>;
};

async function readIntradaySettings() {
  const { swing } = await readSettings();
  try {
    const raw = await readFile(INTRADAY_SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw) as { intraday?: Partial<typeof swing> } & Partial<typeof swing>;
    return { ...swing, ...(parsed.intraday ?? parsed) };
  } catch {
    return swing;
  }
}

async function readIntradayState(today: string): Promise<IntradayState> {
  try {
    const raw = await readFile(INTRADAY_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as IntradayState;
    if (parsed.date === today) return parsed;
  } catch {
    // ignore
  }
  return { date: today, openingRanges: {}, breakouts: {} };
}

async function writeIntradayState(state: IntradayState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${INTRADAY_STATE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(state, null, 2), "utf8");
    await rename(tempFile, INTRADAY_STATE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

function calculateVWAP(candles: Candle[]): number {
  let pvSum = 0;
  let vSum = 0;
  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    pvSum += typical * c.volume;
    vSum += c.volume;
  }
  return vSum > 0 ? pvSum / vSum : 0;
}

function getIstMinutes(date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

export async function runIntradayCycle(): Promise<void> {
  const mins = getIstMinutes();
  // Earliest eligible entry: 09:45 IST; primary entry window ends at 14:30 IST
  if (mins < 9 * 60 + 45 || mins > 14 * 60 + 30) {
    return logger.info("IntradayEngine", "OUTSIDE_ENTRY_WINDOW");
  }

  const regime = await getConfirmedIntradayRegime();
  if (!regime) {
    logger.info("IntradayEngine", "REGIME_UNCONFIRMED");
    return;
  }

  const direction: "BUY" | "SELL" = regime === "Bullish" ? "BUY" : "SELL";
  const today = getIstDateString();
  const state = await readIntradayState(today);
  const settings = await readIntradaySettings();
  const restricted = await getRestrictedCorporateEventSymbols();

  // Invalidate conflicting breakouts if regime flipped
  for (const [sym, b] of Object.entries(state.breakouts)) {
    if (b.direction !== direction && !b.entered) {
      delete state.breakouts[sym];
    }
  }

  // NIFTY 100 universe (first 100 from nifty500.json)
  const universe = (await getNifty500Universe())
    .slice(0, 100)
    .filter((u) => !restricted.has(u.tradingsymbol));

  const trades = await readLocalIntradayTrades();
  let dailyCount = trades.filter(
    (t) => getIstDateString(new Date(t.created_at)) === today && t.status !== "CANCELLED",
  ).length;
  let openCount = trades.filter((t) => t.status === "PLACED").length;
  const openSymbols = new Set(
    trades.filter((t) => t.status === "PLACED").map((t) => t.tradingsymbol.toUpperCase()),
  );
  let remainingBalance = await getAvailableEquityBalance();

  const to = new Date();
  const from5m = new Date(to.getTime() - 2 * 24 * 60 * 60 * 1000);
  const from15m = new Date(to.getTime() - 5 * 24 * 60 * 60 * 1000);

  // Batch quote for bid/ask spread <= 0.15% and price >= 100
  const quoteKeys = universe.map((u) => `NSE:${u.tradingsymbol}`);
  const quotes = await withKiteRetry((kc) => kc.getQuote(quoteKeys));

  const ranked: {
    symbol: string;
    token: number;
    score: number;
    or: OpeningRange;
    candles5m: Candle[];
  }[] = [];

  const decisions = decisionLog("IntradayEngine");
  for (const inst of universe) {
    if (openSymbols.has(inst.tradingsymbol)) {
      decisions.skip(inst.tradingsymbol, "already_open");
      continue;
    }
    const q = quotes[`NSE:${inst.tradingsymbol}`];
    if (!q || q.last_price < 100) {
      decisions.skip(inst.tradingsymbol, "quote_or_price");
      continue;
    }

    const bid = q.depth?.buy?.[0]?.price ?? 0;
    const ask = q.depth?.sell?.[0]?.price ?? 0;
    if (bid > 0 && ask > 0) {
      const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
      if (spreadPct > 0.15) {
        decisions.skip(inst.tradingsymbol, "spread");
        continue;
      }
    }

    try {
      const raw5m = await withKiteRetry((kc) =>
        kc.getHistoricalData(inst.instrument_token, "5minute", from5m, to),
      );
      const today5m: Candle[] = raw5m
        .filter((c) => getIstDateString(new Date(c.date)) === today)
        .map((c) => ({
          date: c.date,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        }));

      if (today5m.length < 6) {
        decisions.skip(inst.tradingsymbol, "history_5m");
        continue;
      }

      // Freeze Opening Range (9:15 inclusive to 9:30 exclusive -> first 3 x 5m candles)
      let or = state.openingRanges[inst.tradingsymbol];
      if (!or) {
        const orCandles = today5m.filter((c) => {
          const m = getIstMinutes(new Date(c.date));
          return m >= 9 * 60 + 15 && m < 9 * 60 + 30;
        });
        if (orCandles.length === 0) {
          decisions.skip(inst.tradingsymbol, "opening_range_missing");
          continue;
        }
        const orHigh = Math.max(...orCandles.map((c) => c.high));
        const orLow = Math.min(...orCandles.map((c) => c.low));
        const orWidthPct = ((orHigh - orLow) / ((orHigh + orLow) / 2)) * 100;
        or = { orHigh, orLow, orWidthPct: +orWidthPct.toFixed(2) };
        state.openingRanges[inst.tradingsymbol] = or;
      }

      if (or.orWidthPct < 0.3 || or.orWidthPct > 2.0) {
        decisions.skip(inst.tradingsymbol, "opening_range_width");
        continue;
      }

      // 15-min trend & ADX > 25
      const raw15m = await withKiteRetry((kc) =>
        kc.getHistoricalData(inst.instrument_token, "15minute", from15m, to),
      );
      if (raw15m.length < 30) {
        decisions.skip(inst.tradingsymbol, "history_15m");
        continue;
      }
      const candles15m: Candle[] = raw15m.map((c) => ({
        date: c.date,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
      const closes15m = candles15m.map((c) => c.close);
      const idx15 = candles15m.length - 1;
      const ema9_15 = calculateEMA(closes15m, 9)[idx15];
      const ema21_15 = calculateEMA(closes15m, 21)[idx15];
      const adx15 = calculateADX(candles15m, 14)[idx15];
      if (Number.isNaN(adx15) || adx15 <= 15) {
        decisions.skip(inst.tradingsymbol, "adx");
        continue;
      }

      if (direction === "BUY" && !(closes15m[idx15] > ema21_15 && ema9_15 > ema21_15)) {
        decisions.skip(inst.tradingsymbol, "buy_trend");
        continue;
      }
      if (direction === "SELL" && !(closes15m[idx15] < ema21_15 && ema9_15 < ema21_15)) {
        decisions.skip(inst.tradingsymbol, "sell_trend");
        continue;
      }

      // 5-min RSI & VWAP
      const closes5m = today5m.map((c) => c.close);
      const rsi5 = calculateRSI(closes5m, 14)[today5m.length - 2];
      if (Number.isNaN(rsi5)) {
        decisions.skip(inst.tradingsymbol, "rsi_unavailable");
        continue;
      }
      if (direction === "BUY" && (rsi5 < 50 || rsi5 > 80)) {
        decisions.skip(inst.tradingsymbol, "buy_rsi");
        continue;
      }
      if (direction === "SELL" && (rsi5 < 20 || rsi5 > 50)) {
        decisions.skip(inst.tradingsymbol, "sell_rsi");
        continue;
      }

      const vwap = calculateVWAP(today5m.slice(0, -1));
      const completedCandle = today5m[today5m.length - 2];
      const completedClose = completedCandle.close;
      if (direction === "BUY" && completedClose <= vwap) {
        decisions.skip(inst.tradingsymbol, "buy_vwap");
        continue;
      }
      if (direction === "SELL" && completedClose >= vwap) {
        decisions.skip(inst.tradingsymbol, "sell_vwap");
        continue;
      }

      // Weighted score (25/20/20/15/10/10)
      const score = +(
        25 +
        Math.min(20, (adx15 / 40) * 20) +
        20 +
        15 +
        10 +
        10
      ).toFixed(2);

      if (score >= 85) {
        ranked.push({ symbol: inst.tradingsymbol, token: inst.instrument_token, score, or, candles5m: today5m });
      } else {
        decisions.skip(inst.tradingsymbol, "score");
      }
    } catch (err) {
      logger.warn("IntradayEngine", "SYMBOL_SCAN_FAILED", { symbol: inst.tradingsymbol, ...errorFields(err) });
    }
  }

  decisions.report();
  const top15 = ranked.sort((a, b) => b.score - a.score).slice(0, 15);

  logger.info("IntradayEngine", "RANKING_COMPLETE", { direction, scanned: universe.length, qualified: ranked.length, symbols: top15.map(item => item.symbol) });
  for (const item of top15) {
    const skip = (reason: string) => logger.info("IntradayEngine", "ENTRY_SKIPPED", { symbol: item.symbol, reason });
    if (dailyCount >= settings.maxDailyTrades || openCount >= settings.maxOpenTrades) {
      logger.info("IntradayEngine", "TRADE_LIMIT", { dailyCount, openCount });
      break;
    }

    const prev = item.candles5m[item.candles5m.length - 3];
    const curr = item.candles5m[item.candles5m.length - 2];
    const existing = state.breakouts[item.symbol];

    if (!existing) {
      const ref = direction === "BUY" ? item.or.orHigh : item.or.orLow;
      const buf = ref * BREAKOUT_BUFFER_PCT;
      const broke =
        direction === "BUY"
          ? prev.close <= ref && curr.close > ref + buf
          : prev.close >= ref && curr.close < ref - buf;
      logger.info("IntradayEngine", broke ? "BREAKOUT_DETECTED" : "WAITING_FOR_BREAKOUT", { symbol: item.symbol, ref, close: curr.close });
      if (broke) {
        state.breakouts[item.symbol] = {
          direction,
          referenceLevel: ref,
          candlesSinceBreakout: 0,
          entered: false,
        };
      }
      continue;
    }

    if (existing.entered) {
      skip("already_entered");
      continue;
    }
    existing.candlesSinceBreakout += 1;
    if (existing.candlesSinceBreakout > MAX_BREAKOUT_AGE) {
      skip("expired");
      delete state.breakouts[item.symbol];
      continue;
    }

    const ref = existing.referenceLevel;
    const intersects = curr.low <= ref * (1 + RETEST_TOLERANCE) && curr.high >= ref * (1 - RETEST_TOLERANCE);
    const retestOk =
      direction === "BUY"
        ? intersects && curr.close > ref && curr.close > curr.open
        : intersects && curr.close < ref && curr.close < curr.open;

    if (!retestOk) {
      skip("retest");
      continue;
    }

    const nextTradeNumber =
      trades.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;
    const plrs = await getPlrsAllocation(nextTradeNumber, settings.tradeAmount);
    const entryPrice = curr.close;
    const sizing = calculateBoundedQuantity(plrs.finalAllocation, entryPrice);
    if (!sizing.ok) {
      skip("sizing");
      continue;
    }

    // MIS intraday uses 5x margin leverage: required cash is 1/5th of orderValue + 0.2% buffer
    const requiredMargin = +((sizing.orderValue / 5) * 1.002).toFixed(2);
    if (remainingBalance < requiredMargin) {
      skip("margin");
      continue;
    }

    const slPct = settings.slPercent / 100;
    const tpPct = Math.max(settings.tpPercent, settings.slPercent * 3) / 100;
    const slPrice =
      direction === "BUY" ? +(entryPrice * (1 - slPct)).toFixed(2) : +(entryPrice * (1 + slPct)).toFixed(2);
    const tpPrice =
      direction === "BUY" ? +(entryPrice * (1 + tpPct)).toFixed(2) : +(entryPrice * (1 - tpPct)).toFixed(2);

    try {
      const order = await logSubmission("IntradayEngine", {
        action: "ENTRY", symbol: item.symbol, quantity: sizing.quantity, side: direction,
        referencePrice: entryPrice, slPrice, tpPrice,
      }, () => withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: "NSE",
          tradingsymbol: item.symbol,
          transaction_type: direction,
          quantity: sizing.quantity,
          product: "MIS",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      ));

      await appendLocalIntradayTrade({
        order_id: order.order_id,
        exchange: "NSE",
        tradingsymbol: item.symbol,
        transaction_type: direction,
        quantity: sizing.quantity,
        product: "MIS",
        order_type: "MARKET",
        variety: "regular",
        price: entryPrice,
        sl_price: slPrice,
        tp_price: tpPrice,
        lane_amount: plrs.laneAmount,
        final_allocation: plrs.finalAllocation,
        status: "PLACED",
        created_at: new Date().toISOString(),
      });

      existing.entered = true;
      dailyCount += 1;
      openCount += 1;
      remainingBalance = +(remainingBalance - requiredMargin).toFixed(2);
      logger.info("IntradayEngine", "ENTRY_RECORDED_LOCALLY", {
        symbol: item.symbol,
        direction,
        quantity: sizing.quantity,
        entryPrice,
        slPrice,
        tpPrice,
        orderId: order.order_id,
      });
    } catch (err) {
      logger.error("IntradayEngine", "ENTRY_PROCESSING_FAILED", {
        symbol: item.symbol,
        ...errorFields(err),
      });
    }
  }

  await writeIntradayState(state);
}
