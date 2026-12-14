import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { calculateEMA, calculateRSI, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { calculateBoundedQuantity } from "./kiteBalance";
import { readSettings } from "./settingsStore";
import { getNifty500Universe, getRestrictedCorporateEventSymbols } from "./universe";

type BacktestTrade = {
  symbol: string;
  entryDate: string;
  entryPrice: number;
  quantity: number;
  slPrice: number;
  tpPrice: number;
  exitDate: string;
  exitPrice: number;
  exitReason: "SL" | "TP" | "MAX_HOLDING" | "END_OF_TEST";
  pnl: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWithinCombinedEntryWindow(d: Date | string): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(d));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const mins = hour * 60 + minute;
  return (mins >= 9 * 60 + 45 && mins <= 11 * 60 + 40) || (mins >= 13 * 60 + 30 && mins <= 15 * 60 + 10);
}

function getIstDate(d: Date | string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(d));
}

function scoreCandidate(
  close: number,
  ema20: number,
  ema50: number,
  ema200: number,
  resistance20d: number,
  relVolume: number,
  rsi14: number,
  avgTurnoverCr: number,
): number {
  const spread20_50 = Math.min(1, Math.max(0, (ema20 - ema50) / ema50 / 0.08));
  const spread50_200 = Math.min(1, Math.max(0, (ema50 - ema200) / ema200 / 0.12));
  const trendScore = ((spread20_50 + spread50_200) / 2) * 25;
  const distToRes = Math.abs(resistance20d - close) / resistance20d;
  const breakoutScore = Math.max(0, 1 - distToRes / 0.05) * 25;
  const volScore = Math.min(1, (relVolume - 1) / 1.5) * 15;
  const alignmentScore = 15;
  const rsiDist = Math.abs(rsi14 - 60) / 10;
  const momentumScore = Math.max(0, 1 - rsiDist) * 10;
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

async function fetch15mCandles100Days(token: number, to: Date): Promise<Candle[]> {
  const all: Candle[] = [];
  // 3 chunks of 55 days (~165 calendar days > 100 trading days)
  for (let c = 2; c >= 0; c--) {
    const chunkTo = new Date(to.getTime() - c * 55 * 24 * 60 * 60 * 1000);
    const chunkFrom = new Date(chunkTo.getTime() - 55 * 24 * 60 * 60 * 1000);
    const raw = await withKiteRetry((kc) =>
      kc.getHistoricalData(token, "15minute", chunkFrom, chunkTo),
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

export async function run100DayBacktest(overrides?: {
  days?: number;
  maxDailyTrades?: number;
  maxOpenTrades?: number;
}) {
  const universe = await getNifty500Universe();
  const restricted = await getRestrictedCorporateEventSymbols();
  const { swing: baseSwing } = await readSettings();
  const swing = {
    ...baseSwing,
    ...(overrides?.maxDailyTrades !== undefined ? { maxDailyTrades: overrides.maxDailyTrades } : {}),
    ...(overrides?.maxOpenTrades !== undefined ? { maxOpenTrades: overrides.maxOpenTrades } : {}),
  };

  const to = new Date();
  const from = new Date(to.getTime() - 520 * 24 * 60 * 60 * 1000); // ~350+ trading days

  const dailyMap = new Map<string, { token: number; candles: Candle[]; ema20: number[]; ema50: number[]; ema200: number[]; rsi14: number[] }>();

  for (const inst of universe) {
    if (restricted.has(inst.tradingsymbol)) continue;
    try {
      const raw = await withKiteRetry((kc) =>
        kc.getHistoricalData(inst.instrument_token, "day", from, to),
      );
      await sleep(350);
      if (raw.length < 310) continue;

      const candles: Candle[] = raw.map((c) => ({
        date: c.date,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
      const closes = candles.map((c) => c.close);
      dailyMap.set(inst.tradingsymbol, {
        token: inst.instrument_token,
        candles,
        ema20: calculateEMA(closes, 20),
        ema50: calculateEMA(closes, 50),
        ema200: calculateEMA(closes, 200),
        rsi14: calculateRSI(closes, 14),
      });
    } catch {
      // skip
    }
  }

  // Use RELIANCE or first symbol's dates as trading calendar for last 100 days
  const ref = dailyMap.values().next().value;
  if (!ref) throw new Error("No daily data loaded.");
  const allDates = ref.candles.map((c) => getIstDate(c.date));
  const testDates = allDates.slice(-(overrides?.days ?? 100));

  // Build daily shortlist per test date & collect unique candidate symbols
  const shortlistByDate = new Map<string, { symbol: string; token: number; resistance20d: number; score: number }[]>();
  const candidateTokens = new Map<string, number>();

  for (const dateStr of testDates) {
    const dayCandidates: { symbol: string; token: number; resistance20d: number; score: number }[] = [];

    for (const [symbol, data] of dailyMap.entries()) {
      const idx = data.candles.findIndex((c) => getIstDate(c.date) === dateStr);
      if (idx < 210) continue;

      const prevIdx = idx - 1;
      const close = data.candles[prevIdx].close;
      if (close < 50 || close > 2000) continue;

      const last20 = data.candles.slice(prevIdx - 19, prevIdx + 1);
      const avgTurnoverCr = last20.reduce((s, c) => s + c.close * c.volume, 0) / 20 / 1e7;
      if (avgTurnoverCr < 10) continue;

      const ema20 = data.ema20[prevIdx];
      const ema50 = data.ema50[prevIdx];
      const ema200 = data.ema200[prevIdx];
      if (!(close > ema20 && ema20 > ema50 && ema50 > ema200)) continue;

      const rsi14 = data.rsi14[prevIdx];
      if (Number.isNaN(rsi14) || rsi14 < 50 || rsi14 > 70) continue;

      const avgVol20 = last20.reduce((s, c) => s + c.volume, 0) / 20;
      const relVolume = avgVol20 > 0 ? data.candles[prevIdx].volume / avgVol20 : 0;
      if (relVolume < 1.5) continue;

      const resistance20d = Math.max(...last20.map((c) => c.high));
      const score = scoreCandidate(close, ema20, ema50, ema200, resistance20d, relVolume, rsi14, avgTurnoverCr);
      dayCandidates.push({ symbol, token: data.token, resistance20d, score });
    }

    const top20 = dayCandidates.sort((a, b) => b.score - a.score).slice(0, 20);
    shortlistByDate.set(dateStr, top20);
    for (const c of top20) candidateTokens.set(c.symbol, c.token);
  }

  // Fetch 15m candles only for candidate symbols
  const intradayBySymbol = new Map<string, Map<string, Candle[]>>();
  for (const [symbol, token] of candidateTokens.entries()) {
    try {
      const candles15m = await fetch15mCandles100Days(token, to);
      const byDate = new Map<string, Candle[]>();
      for (const c of candles15m) {
        const d = getIstDate(c.date);
        const arr = byDate.get(d) ?? [];
        arr.push(c);
        byDate.set(d, arr);
      }
      intradayBySymbol.set(symbol, byDate);
    } catch {
      // skip
    }
  }

  // Simulate trading day by day
  const openPositions: {
    tradeNumber: number;
    symbol: string;
    entryDate: string;
    entryPrice: number;
    quantity: number;
    laneAmount: number;
    totalDeployed: number;
    slPrice: number;
    tpPrice: number;
    daysHeld: number;
  }[] = [];
  const closedTrades: BacktestTrade[] = [];
  const breakoutState = new Map<string, { resistance: number; age: number }>();
  const plrsLanes = new Map<number, { laneAmount: number; totalDeployed: number }[]>();
  const shockAbsorbers: { bonusPerTrade: number; startRound: number; endRound: number }[] = [];
  let nextTradeNumber = 1;

  for (const dateStr of testDates) {
    // 1. Check exits on open positions using daily high/low/close
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      pos.daysHeld += 1;
      const dData = dailyMap.get(pos.symbol);
      const dayCandle = dData?.candles.find((c) => getIstDate(c.date) === dateStr);
      if (!dayCandle) continue;

      let exitPrice: number | null = null;
      let exitReason: BacktestTrade["exitReason"] | null = null;

      if (dayCandle.low <= pos.slPrice) {
        exitPrice = pos.slPrice;
        exitReason = "SL";
      } else if (dayCandle.high >= pos.tpPrice) {
        exitPrice = pos.tpPrice;
        exitReason = "TP";
      } else if (pos.daysHeld >= 15) {
        exitPrice = dayCandle.close;
        exitReason = "MAX_HOLDING";
      }

      if (exitPrice !== null && exitReason !== null) {
        const pnl = +((exitPrice - pos.entryPrice) * pos.quantity).toFixed(2);
        closedTrades.push({
          symbol: pos.symbol,
          entryDate: pos.entryDate,
          entryPrice: pos.entryPrice,
          quantity: pos.quantity,
          slPrice: pos.slPrice,
          tpPrice: pos.tpPrice,
          exitDate: dateStr,
          exitPrice,
          exitReason,
          pnl,
        });

        const roundNumber = Math.ceil(pos.tradeNumber / 10);
        const laneIndex = (pos.tradeNumber - 1) % 10;
        if (pnl > 0) {
          plrsLanes.set(laneIndex, []);
        } else {
          const prior = [...(plrsLanes.get(laneIndex) ?? []), { laneAmount: pos.laneAmount, totalDeployed: pos.totalDeployed }];
          if (prior.length >= 5) {
            const sumPrev = prior.reduce((s, v) => s + v.totalDeployed, 0);
            const t6 = +(pos.laneAmount + 0.14 * sumPrev).toFixed(2);
            const bonusPerTrade = +(Math.max(0, t6 - swing.tradeAmount) / 40).toFixed(2);
            if (bonusPerTrade > 0) {
              shockAbsorbers.push({ bonusPerTrade, startRound: roundNumber + 1, endRound: roundNumber + 4 });
            }
            plrsLanes.set(laneIndex, []);
          } else {
            plrsLanes.set(laneIndex, prior);
          }
        }

        openPositions.splice(i, 1);
      }
    }

    // 2. Check Breakout + Retest entries on today's 15m candles
    const shortlist = shortlistByDate.get(dateStr) ?? [];
    let dailyEntries = 0;

    for (const stock of shortlist) {
      if (dailyEntries >= swing.maxDailyTrades || openPositions.length >= swing.maxOpenTrades) break;
      if (openPositions.some((p) => p.symbol === stock.symbol)) continue;

      const day15m = intradayBySymbol.get(stock.symbol)?.get(dateStr) ?? [];
      if (day15m.length < 3) continue;

      for (let k = 1; k < day15m.length; k++) {
        const prev = day15m[k - 1];
        const curr = day15m[k];
        const st = breakoutState.get(stock.symbol);

        if (!st) {
          if (prev.close <= stock.resistance20d && curr.close > stock.resistance20d * 1.001) {
            breakoutState.set(stock.symbol, { resistance: stock.resistance20d, age: 0 });
          }
          continue;
        }

        st.age += 1;
        if (st.age > 8) {
          breakoutState.delete(stock.symbol);
          continue;
        }

        const res = st.resistance;
        const intersects = curr.low <= res * 1.0025 && curr.high >= res * 0.9975;
        if (intersects && curr.close > res && curr.close > curr.open && isWithinCombinedEntryWindow(curr.date)) {
          if (nextTradeNumber > 10 && openPositions.some((p) => p.tradeNumber === nextTradeNumber - 10)) {
            break;
          }

          const roundNumber = Math.ceil(nextTradeNumber / 10);
          const laneIndex = (nextTradeNumber - 1) % 10;
          const prior = plrsLanes.get(laneIndex) ?? [];
          let laneAmount = swing.tradeAmount;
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

          const entryPrice = curr.close;
          const sizing = calculateBoundedQuantity(finalAllocation, entryPrice);
          if (!sizing.ok) {
            breakoutState.delete(stock.symbol);
            break;
          }

          const tpPercent = Math.max(swing.tpPercent, swing.slPercent * 3);
          openPositions.push({
            tradeNumber: nextTradeNumber,
            symbol: stock.symbol,
            entryDate: dateStr,
            entryPrice,
            quantity: sizing.quantity,
            laneAmount,
            totalDeployed: finalAllocation,
            slPrice: +(entryPrice * (1 - swing.slPercent / 100)).toFixed(2),
            tpPrice: +(entryPrice * (1 + tpPercent / 100)).toFixed(2),
            daysHeld: 0,
          });
          nextTradeNumber += 1;
          breakoutState.delete(stock.symbol);
          dailyEntries += 1;
          break;
        }
      }
    }
  }

  const wins = closedTrades.filter((t) => t.pnl > 0);
  const losses = closedTrades.filter((t) => t.pnl <= 0);
  const netPnl = +closedTrades.reduce((s, t) => s + t.pnl, 0).toFixed(2);
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? 999 : 0;

  const summary = {
    testDays: testDates.length,
    uniqueShortlistedStocks: candidateTokens.size,
    totalClosedTrades: closedTrades.length,
    openAtEnd: openPositions.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closedTrades.length > 0 ? +((wins.length / closedTrades.length) * 100).toFixed(2) : 0,
    netPnl,
    profitFactor,
  };

  await mkdir(path.join(process.cwd(), "test"), { recursive: true });
  await writeFile(
    path.join(process.cwd(), "test", "backtest-100d.json"),
    JSON.stringify({ summary, closedTrades, openPositions }, null, 2),
  );

  console.log("=== 100-DAY BACKTEST SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
}
