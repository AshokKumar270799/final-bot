import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { calculateADX, calculateEMA, calculateRSI, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { getIstDateString } from "./marketCalendar";
import { readSettings } from "./settingsStore";
import { getNseInstrumentMap } from "./universe";

type OptionBacktestTrade = {
  symbol: string;
  optionType: "CE" | "PE";
  date: string;
  entryTime: string;
  entryPrice: number;
  quantity: number;
  tradedAmount: number;
  slPrice: number;
  tpPrice: number;
  exitTime: string;
  exitPrice: number;
  closedAmount: number;
  exitReason: "SL" | "TP" | "EOD_SQUAREOFF";
  pnl: number;
};

function getIstMinutes(d: Date | string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(d));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function calculateVWAP(candles: Candle[]): number {
  let pv = 0;
  let v = 0;
  for (const c of candles) {
    pv += ((c.high + c.low + c.close) / 3) * c.volume;
    v += c.volume;
  }
  return v > 0 ? pv / v : 0;
}

async function fetchNiftyChunked(
  token: number,
  interval: "5minute" | "15minute",
  totalCalendarDays: number,
): Promise<Candle[]> {
  const to = new Date();
  const chunkSize = 55;
  const numChunks = Math.ceil(totalCalendarDays / chunkSize);
  const all: Candle[] = [];

  for (let c = numChunks - 1; c >= 0; c--) {
    const chunkTo = new Date(to.getTime() - c * chunkSize * 24 * 60 * 60 * 1000);
    const chunkFrom = new Date(chunkTo.getTime() - chunkSize * 24 * 60 * 60 * 1000);
    const raw = await withKiteRetry((kc) =>
      kc.getHistoricalData(token, interval, chunkFrom, chunkTo),
    );
    for (const item of raw) {
      all.push({
        date: item.date,
        open: item.open,
        high: item.high,
        low: item.low,
        close: item.close,
        volume: item.volume,
      });
    }
  }
  return all;
}

export async function runOptionBacktest(days = 5) {
  const { option: settings } = await readSettings();
  const nseMap = await getNseInstrumentMap();
  const niftyToken = nseMap.get("NIFTY 50") ?? 256265;

  const calendarDays = Math.ceil(days * 1.6) + 10;

  const [nifty15m, nifty5m] = await Promise.all([
    fetchNiftyChunked(niftyToken, "15minute", calendarDays),
    fetchNiftyChunked(niftyToken, "5minute", calendarDays),
  ]);

  const allNfo = await withKiteRetry((kc) => kc.getInstruments("NFO"));
  const niftyOptions = allNfo
    .filter((i) => i.name === "NIFTY" && (i.instrument_type === "CE" || i.instrument_type === "PE") && i.expiry)
    .map((i) => ({
      tradingsymbol: i.tradingsymbol,
      instrument_token: Number(i.instrument_token),
      strike: Number(i.strike),
      expiry: new Date(i.expiry),
      instrument_type: i.instrument_type as "CE" | "PE",
      lot_size: Number(i.lot_size) || 75,
    }));

  const uniqueDates = Array.from(new Set(nifty15m.map((c) => getIstDateString(new Date(c.date)))));
  const testDates = uniqueDates.slice(-days);

  const closes15 = nifty15m.map((c) => c.close);
  const ema9_15 = calculateEMA(closes15, 9);
  const ema21_15 = calculateEMA(closes15, 21);
  const ema50_15 = calculateEMA(closes15, 50);
  const adx15 = calculateADX(nifty15m, 14);

  const trades: OptionBacktestTrade[] = [];

  for (const dateStr of testDates) {
    const dayNiftyIdx = nifty15m
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => getIstDateString(new Date(c.date)) === dateStr);

    let optionType: "CE" | "PE" | null = null;
    let prevRegime: "Bullish" | "Bearish" | null = null;
    let regimeConfirmedAt = 0;

    for (const { c, idx } of dayNiftyIdx) {
      if (idx < 50) continue;
      const close = closes15[idx];
      const e21 = ema21_15[idx];
      const e50 = ema50_15[idx];
      const adx = adx15[idx] ?? 0;
      const slopePos = e21 > ema21_15[idx - 1];
      let reg: "Bullish" | "Bearish" | null = null;
      if (close > e21 && e21 > e50 && slopePos && adx >= 15) reg = "Bullish";
      else if (close < e21 && e21 < e50 && !slopePos && adx >= 15) reg = "Bearish";

      if (reg) {
        optionType = reg === "Bullish" ? "CE" : "PE";
        regimeConfirmedAt = new Date(c.date).getTime();
        break;
      }
    }

    if (!optionType) continue;

    const day5m = nifty5m.filter((c) => getIstDateString(new Date(c.date)) === dateStr);
    if (day5m.length < 15) continue;

    const rsi5 = calculateRSI(day5m.map((c) => c.close), 14);
    let dailyTrades = 0;
    const maxPerDay = settings.maxDailyTrades;

    for (let k = 4; k < day5m.length; k++) {
      if (dailyTrades >= maxPerDay) break;
      const curr = day5m[k];
      if (new Date(curr.date).getTime() < regimeConfirmedAt) continue;
      const mins = getIstMinutes(curr.date);
      if (mins < 9 * 60 + 35 || mins > 14 * 60) continue;

      const r5 = rsi5[k];
      if (Number.isNaN(r5)) continue;

      if (optionType === "CE" && (r5 < 50 || r5 > 80)) continue;
      if (optionType === "PE" && (r5 < 20 || r5 > 50)) continue;

      const idx15 = nifty15m.findIndex((c) => new Date(c.date).getTime() >= new Date(curr.date).getTime());
      if (idx15 < 25 || (adx15[idx15] ?? 0) <= 15) continue;
      if (optionType === "CE" && !(closes15[idx15] > ema21_15[idx15] && ema9_15[idx15] > ema21_15[idx15])) continue;
      if (optionType === "PE" && !(closes15[idx15] < ema21_15[idx15] && ema9_15[idx15] < ema21_15[idx15])) continue;

      const atmStrike = Math.round(curr.close / 50) * 50;
      const syntheticSymbol = `NIFTY_${atmStrike}_${optionType}`;
      const lotSize = 75;
      const entrySpot = curr.close;
      // Approximate ATM option premium (~0.6% of NIFTY spot) and 0.50 Delta move
      const entryPrice = +(entrySpot * 0.006).toFixed(2);
      const delta = 0.5;
      const lots = Math.max(1, Math.round(settings.tradeAmount / (entryPrice * lotSize)));
      const quantity = lots * lotSize;
      const slPrice = +(entryPrice * (1 - settings.slPercent / 100)).toFixed(2);
      const tpPrice = +(entryPrice * (1 + Math.max(settings.tpPercent, settings.slPercent * 3) / 100)).toFixed(2);

      let exitPrice = entryPrice;
      let exitTime = new Date(curr.date).toISOString();
      let exitReason: OptionBacktestTrade["exitReason"] = "EOD_SQUAREOFF";

      let exitIdx = k + 1;
      for (let m = k + 1; m < day5m.length; m++) {
        exitIdx = m;
        const bar = day5m[m];
        const barHighPrem = +(entryPrice + (optionType === "CE" ? bar.high - entrySpot : entrySpot - bar.low) * delta).toFixed(2);
        const barLowPrem = +(entryPrice + (optionType === "CE" ? bar.low - entrySpot : entrySpot - bar.high) * delta).toFixed(2);
        const barClosePrem = Math.max(1, +(entryPrice + (optionType === "CE" ? bar.close - entrySpot : entrySpot - bar.close) * delta).toFixed(2));

        if (barLowPrem <= slPrice) {
          exitPrice = slPrice;
          exitTime = new Date(bar.date).toISOString();
          exitReason = "SL";
          break;
        }
        if (barHighPrem >= tpPrice) {
          exitPrice = tpPrice;
          exitTime = new Date(bar.date).toISOString();
          exitReason = "TP";
          break;
        }
        if (getIstMinutes(bar.date) >= 15 * 60 + 10) {
          exitPrice = barClosePrem;
          exitTime = new Date(bar.date).toISOString();
          exitReason = "EOD_SQUAREOFF";
          break;
        }
      }

      const pnl = +((exitPrice - entryPrice) * quantity).toFixed(2);
      trades.push({
        symbol: syntheticSymbol,
        optionType,
        date: dateStr,
        entryTime: new Date(curr.date).toISOString(),
        entryPrice,
        quantity,
        tradedAmount: +(entryPrice * quantity).toFixed(2),
        slPrice,
        tpPrice,
        exitTime,
        exitPrice,
        closedAmount: +(exitPrice * quantity).toFixed(2),
        exitReason,
        pnl,
      });
      dailyTrades += 1;
      k = exitIdx;
    }
  }

  const tpHits = trades.filter((t) => t.exitReason === "TP").length;
  const slHits = trades.filter((t) => t.exitReason === "SL").length;
  const forceExits = trades.filter((t) => t.exitReason === "EOD_SQUAREOFF").length;
  const netPnl = +trades.reduce((s, t) => s + t.pnl, 0).toFixed(2);
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? 999 : 0;

  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  for (const t of trades) {
    equity += t.pnl;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  const summary = {
    testDays: testDates.length,
    totalTrades: trades.length,
    tpHits,
    slHits,
    forceExits,
    winRatePct: trades.length > 0 ? +((tpHits / trades.length) * 100).toFixed(2) : 0,
    profitFactor,
    maxDrawdown: +maxDrawdown.toFixed(2),
    netPnl,
  };

  await mkdir(path.join(process.cwd(), "test"), { recursive: true });
  await writeFile(
    path.join(process.cwd(), "test", `option-backtest-${days}d.json`),
    JSON.stringify({ summary, trades }, null, 2),
  );

  console.log(`=== OPTION ${days}-DAY BACKTEST SUMMARY ===`);
  console.log(JSON.stringify(summary, null, 2));
}
