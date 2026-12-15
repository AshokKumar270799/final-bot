import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { calculateADX, calculateEMA, calculateRSI, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { calculateBoundedQuantity } from "./kiteBalance";
import { getIstDateString } from "./marketCalendar";
import { readSettings } from "./settingsStore";
import { getNifty500Universe, getNseInstrumentMap, getRestrictedCorporateEventSymbols } from "./universe";

type IntradayBacktestTrade = {
  symbol: string;
  direction: "BUY" | "SELL";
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function fetchCandlesChunked(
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
    await sleep(350);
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

export async function runIntraday5DayBacktest(days = 5) {
  const restricted = await getRestrictedCorporateEventSymbols();
  const universe = (await getNifty500Universe())
    .slice(0, 100)
    .filter((u) => !restricted.has(u.tradingsymbol));
  const { swing } = await readSettings();
  let intradaySettings = swing;
  try {
    const rawIntraday = await readFile(path.join(process.cwd(), "data", "intraday-settings.json"), "utf8");
    const parsed = JSON.parse(rawIntraday) as { intraday?: Partial<typeof swing> } & Partial<typeof swing>;
    intradaySettings = { ...swing, ...(parsed.intraday ?? parsed) };
  } catch {
    // fallback to swing settings
  }
  const nseMap = await getNseInstrumentMap();
  const niftyToken = nseMap.get("NIFTY 50") ?? 256265;

  const calendarDays = Math.ceil(days * 1.6) + 10;

  // 1. Fetch NIFTY 50 15m candles for regime
  const nifty15m = await fetchCandlesChunked(niftyToken, "15minute", calendarDays);
  const niftyCloses = nifty15m.map((c) => c.close);
  const niftyEma21 = calculateEMA(niftyCloses, 21);
  const niftyEma50 = calculateEMA(niftyCloses, 50);
  const niftyAdx = calculateADX(nifty15m, 14);

  const uniqueDates = Array.from(new Set(nifty15m.map((c) => getIstDateString(new Date(c.date)))));
  const testDates = uniqueDates.slice(-days);

  // 2. Determine confirmed regime per day first
  const regimeByDate = new Map<string, "BUY" | "SELL">();
  for (const dateStr of testDates) {
    const dayNiftyIdx = nifty15m
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => getIstDateString(new Date(c.date)) === dateStr);

    let confirmedDirection: "BUY" | "SELL" | null = null;
    let prevRegime: "Bullish" | "Bearish" | null = null;

    for (const { idx } of dayNiftyIdx) {
      if (idx < 50) continue;
      const close = niftyCloses[idx];
      const e21 = niftyEma21[idx];
      const e50 = niftyEma50[idx];
      const adx = niftyAdx[idx] ?? 0;
      const slopePos = e21 > niftyEma21[idx - 1];
      let reg: "Bullish" | "Bearish" | null = null;
      if (close > e21 && e21 > e50 && slopePos && adx >= 25) reg = "Bullish";
      else if (close < e21 && e21 < e50 && !slopePos && adx >= 25) reg = "Bearish";

      if (reg && reg === prevRegime) {
        confirmedDirection = reg === "Bullish" ? "BUY" : "SELL";
        break;
      }
      prevRegime = reg;
    }

    if (confirmedDirection) regimeByDate.set(dateStr, confirmedDirection);
  }

  // 3. Stream one stock at a time to keep memory footprint O(1)
  type RawSignal = {
    symbol: string;
    direction: "BUY" | "SELL";
    date: string;
    entryTime: string;
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    exitTime: string;
    exitPrice: number;
    exitReason: "SL" | "TP" | "EOD_SQUAREOFF";
  };
  const signals: RawSignal[] = [];

  for (const inst of universe) {
    let c5All: Candle[] = [];
    let c15All: Candle[] = [];
    try {
      c5All = await fetchCandlesChunked(inst.instrument_token, "5minute", calendarDays);
      c15All = await fetchCandlesChunked(inst.instrument_token, "15minute", calendarDays);
    } catch {
      continue;
    }

    const closes15 = c15All.map((c) => c.close);
    const ema9_15 = calculateEMA(closes15, 9);
    const ema21_15 = calculateEMA(closes15, 21);
    const adx15 = calculateADX(c15All, 14);

    for (const dateStr of testDates) {
      const confirmedDirection = regimeByDate.get(dateStr);
      if (!confirmedDirection) continue;

      const day5m = c5All.filter((c) => getIstDateString(new Date(c.date)) === dateStr);
      if (day5m.length < 15) continue;

      const orCandles = day5m.filter((c) => {
        const m = getIstMinutes(c.date);
        return m >= 9 * 60 + 15 && m < 9 * 60 + 30;
      });
      if (orCandles.length === 0) continue;
      const orHigh = Math.max(...orCandles.map((c) => c.high));
      const orLow = Math.min(...orCandles.map((c) => c.low));
      const orWidthPct = ((orHigh - orLow) / ((orHigh + orLow) / 2)) * 100;
      if (orWidthPct < 0.3 || orWidthPct > 2.0) continue;

      const rsi5 = calculateRSI(day5m.map((c) => c.close), 14);
      let breakoutRef: number | null = null;
      let breakoutAge = 0;

      for (let k = 4; k < day5m.length; k++) {
        const prev = day5m[k - 1];
        const curr = day5m[k];
        const mins = getIstMinutes(curr.date);
        if (mins < 9 * 60 + 45 || mins > 14 * 60 + 30) continue;

        if (breakoutRef === null) {
          const ref = confirmedDirection === "BUY" ? orHigh : orLow;
          const broke =
            confirmedDirection === "BUY"
              ? prev.close <= ref && curr.close > ref * 1.001
              : prev.close >= ref && curr.close < ref * 0.999;
          if (broke) {
            breakoutRef = ref;
            breakoutAge = 0;
          }
          continue;
        }

        breakoutAge += 1;
        if (breakoutAge > 6) {
          breakoutRef = null;
          continue;
        }

        const intersects = curr.low <= breakoutRef * 1.0015 && curr.high >= breakoutRef * 0.9985;
        const retestOk =
          confirmedDirection === "BUY"
            ? intersects && curr.close > breakoutRef && curr.close > curr.open
            : intersects && curr.close < breakoutRef && curr.close < curr.open;
        if (!retestOk) continue;

        const prevVwap = calculateVWAP(day5m.slice(0, k));
        const vwap = calculateVWAP(day5m.slice(0, k + 1));
        const r5 = rsi5[k];
        if (Number.isNaN(r5)) continue;
        if (confirmedDirection === "BUY" && (!(curr.close > vwap && vwap > prevVwap) || r5 < 55 || r5 > 70)) continue;
        if (confirmedDirection === "SELL" && (!(curr.close < vwap && vwap < prevVwap) || r5 < 30 || r5 > 45)) continue;

        const priorBars = day5m.slice(0, k);
        const avgVol = priorBars.reduce((s, c) => s + c.volume, 0) / priorBars.length;
        const rvol = avgVol > 0 ? curr.volume / avgVol : 0;
        if (rvol < 1.5) continue;

        const idx15 = c15All.findIndex((c) => new Date(c.date).getTime() >= new Date(curr.date).getTime());
        if (idx15 < 25) continue;
        if ((adx15[idx15] ?? 0) <= 25) continue;
        if (confirmedDirection === "BUY" && !(closes15[idx15] > ema21_15[idx15] && ema9_15[idx15] > ema21_15[idx15])) continue;
        if (confirmedDirection === "SELL" && !(closes15[idx15] < ema21_15[idx15] && ema9_15[idx15] < ema21_15[idx15])) continue;

        const entryPrice = curr.close;
        const slPct = intradaySettings.slPercent / 100;
        const tpPct = Math.max(intradaySettings.tpPercent, intradaySettings.slPercent * 3) / 100;
        const slPrice =
          confirmedDirection === "BUY"
            ? +(entryPrice * (1 - slPct)).toFixed(2)
            : +(entryPrice * (1 + slPct)).toFixed(2);
        const tpPrice =
          confirmedDirection === "BUY"
            ? +(entryPrice * (1 + tpPct)).toFixed(2)
            : +(entryPrice * (1 - tpPct)).toFixed(2);

        let exitPrice = entryPrice;
        let exitTime = new Date(curr.date).toISOString();
        let exitReason: RawSignal["exitReason"] = "EOD_SQUAREOFF";

        for (let m = k + 1; m < day5m.length; m++) {
          const bar = day5m[m];
          const barMins = getIstMinutes(bar.date);
          if (confirmedDirection === "BUY") {
            if (bar.low <= slPrice) {
              exitPrice = slPrice;
              exitTime = new Date(bar.date).toISOString();
              exitReason = "SL";
              break;
            }
            if (bar.high >= tpPrice) {
              exitPrice = tpPrice;
              exitTime = new Date(bar.date).toISOString();
              exitReason = "TP";
              break;
            }
          } else {
            if (bar.high >= slPrice) {
              exitPrice = slPrice;
              exitTime = new Date(bar.date).toISOString();
              exitReason = "SL";
              break;
            }
            if (bar.low <= tpPrice) {
              exitPrice = tpPrice;
              exitTime = new Date(bar.date).toISOString();
              exitReason = "TP";
              break;
            }
          }
          if (barMins >= 15 * 60 + 10) {
            exitPrice = bar.close;
            exitTime = new Date(bar.date).toISOString();
            exitReason = "EOD_SQUAREOFF";
            break;
          }
        }

        signals.push({
          symbol: inst.tradingsymbol,
          direction: confirmedDirection,
          date: dateStr,
          entryTime: new Date(curr.date).toISOString(),
          entryPrice,
          slPrice,
          tpPrice,
          exitTime,
          exitPrice,
          exitReason,
        });
        break;
      }
    }
  }

  // 4. Replay signals chronologically with maxDailyTrades + PLRS 14% compounding
  signals.sort((a, b) => new Date(a.entryTime).getTime() - new Date(b.entryTime).getTime());

  const trades: IntradayBacktestTrade[] = [];
  const plrsLanes = new Map<number, { laneAmount: number; totalDeployed: number }[]>();
  const laneOverrides = new Map<number, number>();
  const shockAbsorbers: { bonusPerTrade: number; startRound: number; endRound: number }[] = [];
  const dailyCountMap = new Map<string, number>();
  let nextTradeNumber = 1;

  for (const sig of signals) {
    const dc = dailyCountMap.get(sig.date) ?? 0;
    if (dc >= intradaySettings.maxDailyTrades) continue;

    const roundNumber = Math.ceil(nextTradeNumber / 10);
    const laneIndex = (nextTradeNumber - 1) % 10;
    const prior = plrsLanes.get(laneIndex) ?? [];
    let laneAmount = laneOverrides.get(laneIndex) ?? intradaySettings.tradeAmount;
    if (prior.length > 0) {
      const last = prior[prior.length - 1];
      const sumPrev = prior.reduce((s, v) => s + v.totalDeployed, 0);
      laneAmount = +(last.laneAmount + 0.14 * sumPrev).toFixed(2);
    }
    const activeBonus = +shockAbsorbers
      .filter((s) => roundNumber >= s.startRound && roundNumber <= s.endRound)
      .reduce((sum, s) => sum + s.bonusPerTrade, 0)
      .toFixed(2);
    const finalAllocation = +(laneAmount + activeBonus).toFixed(2);

    const sizing = calculateBoundedQuantity(finalAllocation, sig.entryPrice);
    if (!sizing.ok) continue;

    const pnl = +(
      (sig.direction === "BUY" ? sig.exitPrice - sig.entryPrice : sig.entryPrice - sig.exitPrice) *
      sizing.quantity
    ).toFixed(2);

    if (sig.exitReason === "EOD_SQUAREOFF") {
      laneOverrides.set(laneIndex, finalAllocation);
    } else {
      laneOverrides.delete(laneIndex);
      if (pnl > 0) {
        plrsLanes.set(laneIndex, []);
      } else {
        const nextPrior = [...prior, { laneAmount, totalDeployed: finalAllocation }];
        if (nextPrior.length >= 5) {
          const sumPrev = nextPrior.reduce((s, v) => s + v.totalDeployed, 0);
          const t6 = +(laneAmount + 0.14 * sumPrev).toFixed(2);
          const bonusPerTrade = +(Math.max(0, t6 - intradaySettings.tradeAmount) / 40).toFixed(2);
          if (bonusPerTrade > 0) {
            shockAbsorbers.push({ bonusPerTrade, startRound: roundNumber + 1, endRound: roundNumber + 4 });
          }
          plrsLanes.set(laneIndex, []);
        } else {
          plrsLanes.set(laneIndex, nextPrior);
        }
      }
    }

    trades.push({
      symbol: sig.symbol,
      direction: sig.direction,
      date: sig.date,
      entryTime: sig.entryTime,
      entryPrice: sig.entryPrice,
      quantity: sizing.quantity,
      tradedAmount: +(sig.entryPrice * sizing.quantity).toFixed(2),
      slPrice: sig.slPrice,
      tpPrice: sig.tpPrice,
      exitTime: sig.exitTime,
      exitPrice: sig.exitPrice,
      closedAmount: +(sig.exitPrice * sizing.quantity).toFixed(2),
      exitReason: sig.exitReason,
      pnl,
    });
    dailyCountMap.set(sig.date, dc + 1);
    nextTradeNumber += 1;
  }

  const tpHits = trades.filter((t) => t.exitReason === "TP");
  const slHits = trades.filter((t) => t.exitReason === "SL");
  const forceExits = trades.filter((t) => t.exitReason === "EOD_SQUAREOFF");
  const netPnl = +trades.reduce((s, t) => s + t.pnl, 0).toFixed(2);

  const summary = {
    testDays: testDates.length,
    totalTrades: trades.length,
    tpHits: tpHits.length,
    slHits: slHits.length,
    forceExits: forceExits.length,
    winRatePct: trades.length > 0 ? +((tpHits.length / trades.length) * 100).toFixed(2) : 0,
    netPnl,
  };

  await mkdir(path.join(process.cwd(), "test"), { recursive: true });
  await writeFile(
    path.join(process.cwd(), "test", `intraday-backtest-${days}d.json`),
    JSON.stringify({ summary, trades }, null, 2),
  );

  console.log(`=== INTRADAY ${days}-DAY BACKTEST SUMMARY ===`);
  console.log(JSON.stringify(summary, null, 2));
}
