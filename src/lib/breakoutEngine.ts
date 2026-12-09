import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { withKiteRetry } from "./kiteAuth";
import { calculateBoundedQuantity, getAvailableEquityBalance } from "./kiteBalance";
import { isWithinEntryWindowIST } from "./kiteMonitor";
import { isBullishRegimeConfirmed } from "./marketRegime";
import { getPlrsAllocation } from "./plrsEngine";
import { readSettings } from "./settingsStore";
import { readShortlist } from "./stockScanner";
import { appendLocalTrade, isPreviousRoundSlotOpen, readLocalTrades } from "./tradeStore";

const DATA_DIR = path.join(process.cwd(), "data");
const BREAKOUT_STATE_FILE = path.join(DATA_DIR, "breakout-state.json");

const RETEST_TOLERANCE = 0.0025; // 0.25%
const MAX_BREAKOUT_AGE_CANDLES = 8; // 8 * 15m = 120 trading minutes
const BREAKOUT_BUFFER_PCT = 0.001; // 0.1% buffer above resistance

export type BreakoutStateEntry = {
  tradingsymbol: string;
  frozenResistance: number;
  breakoutCandleTime: string;
  candlesSinceBreakout: number;
  entered: boolean;
};

export async function readBreakoutStates(): Promise<Record<string, BreakoutStateEntry>> {
  try {
    const raw = await readFile(BREAKOUT_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, BreakoutStateEntry>)
      : {};
  } catch {
    return {};
  }
}

async function writeBreakoutStates(states: Record<string, BreakoutStateEntry>): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${BREAKOUT_STATE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(states, null, 2), "utf8");
    await rename(tempFile, BREAKOUT_STATE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

function getTodayIstDateString(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Evaluates 15-minute Breakout + Retest on the Top 20 shortlisted stocks
 * and places CNC BUY orders when all regime, timing, and risk checks pass.
 */
export async function runBreakoutRetestCycle(): Promise<void> {
  const confirmedBullish = await isBullishRegimeConfirmed();
  if (!confirmedBullish) {
    return;
  }

  const shortlist = await readShortlist();
  if (shortlist.length === 0) {
    return;
  }

  const states = await readBreakoutStates();
  const { swing } = await readSettings();
  const trades = await readLocalTrades();

  const todayIst = getTodayIstDateString();
  let dailyTradesCount = trades.filter((t) => {
    const d = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(t.created_at));
    return d === todayIst && t.status !== "CANCELLED";
  }).length;

  const openTrades = trades.filter((t) => t.status === "PLACED");
  let openTradesCount = openTrades.length;
  const openSymbols = new Set(
    openTrades
      .filter((t) => t.transaction_type === "BUY")
      .map((t) => t.tradingsymbol.toUpperCase()),
  );
  let remainingBalance = await getAvailableEquityBalance();

  const to = new Date();
  const from = new Date(to.getTime() - 3 * 24 * 60 * 60 * 1000);

  for (const stock of shortlist) {
    try {
      if (openSymbols.has(stock.tradingsymbol.toUpperCase())) {
        continue;
      }

      const candles = await withKiteRetry((kc) =>
        kc.getHistoricalData(stock.instrument_token, "15minute", from, to),
      );
      if (candles.length < 4) continue;

      // Use completed 15-minute candles only (exclude the currently forming last candle)
      const prev = candles[candles.length - 3];
      const curr = candles[candles.length - 2];
      let existing: BreakoutStateEntry | undefined = states[stock.tradingsymbol];

      // Reset stale entered state once the previous trade is closed
      if (existing?.entered) {
        delete states[stock.tradingsymbol];
        existing = undefined;
      }

      // Step 2: Detect Breakout if not already tracking one
      if (!existing) {
        const resistance = stock.resistance20d;
        const buffer = resistance * BREAKOUT_BUFFER_PCT;
        if (prev.close <= resistance && curr.close > resistance + buffer) {
          states[stock.tradingsymbol] = {
            tradingsymbol: stock.tradingsymbol,
            frozenResistance: resistance,
            breakoutCandleTime: new Date(curr.date).toISOString(),
            candlesSinceBreakout: 0,
            entered: false,
          };
        }
        continue;
      }

      if (existing.entered) {
        continue;
      }

      existing.candlesSinceBreakout += 1;
      if (existing.candlesSinceBreakout > MAX_BREAKOUT_AGE_CANDLES) {
        delete states[stock.tradingsymbol];
        continue;
      }

      // Step 3: Confirm Retest
      const res = existing.frozenResistance;
      const lowerBand = res * (1 - RETEST_TOLERANCE);
      const upperBand = res * (1 + RETEST_TOLERANCE);
      const intersectsBand = curr.low <= upperBand && curr.high >= lowerBand;
      const closesAboveResistance = curr.close > res;
      const bullishCandle = curr.close > curr.open;

      if (!intersectsBand || !closesAboveResistance || !bullishCandle) {
        continue;
      }

      // Step 4: Entry window + Capital & Risk validations
      if (!isWithinEntryWindowIST()) {
        continue;
      }
      if (dailyTradesCount >= swing.maxDailyTrades || openTradesCount >= swing.maxOpenTrades) {
        continue;
      }

      const slotCheck = await isPreviousRoundSlotOpen();
      if (slotCheck.blocked) {
        console.warn(
          `[BreakoutEngine] Skipping ${stock.tradingsymbol}: Trade #${slotCheck.nextTradeNumber} blocked while Trade #${slotCheck.blockingTradeNumber} is still open.`,
        );
        break;
      }

      const entryPrice = curr.close;
      const plrs = await getPlrsAllocation(slotCheck.nextTradeNumber, swing.tradeAmount);
      const sizing = calculateBoundedQuantity(plrs.finalAllocation, entryPrice);
      if (!sizing.ok) {
        console.warn(
          `[BreakoutEngine] Skipping ${stock.tradingsymbol}: order value ₹${sizing.orderValue} outside [₹${sizing.minAmount}, ₹${sizing.maxAmount}].`,
        );
        continue;
      }

      const quantity = sizing.quantity;
      const requiredWithBuffer = +(sizing.orderValue * 1.002).toFixed(2);
      if (remainingBalance < requiredWithBuffer) {
        console.warn(
          `[BreakoutEngine] Skipping ${stock.tradingsymbol}: insufficient balance (available ₹${remainingBalance.toFixed(2)}, required ₹${requiredWithBuffer.toFixed(2)}).`,
        );
        continue;
      }
      const slPrice = +(entryPrice * (1 - swing.slPercent / 100)).toFixed(2);
      // Enforce 1:3 initial SL:TP (or configured tpPercent if higher)
      const tpPercent = Math.max(swing.tpPercent, swing.slPercent * 3);
      const tpPrice = +(entryPrice * (1 + tpPercent / 100)).toFixed(2);

      const order = await withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: "NSE",
          tradingsymbol: stock.tradingsymbol,
          transaction_type: "BUY",
          quantity,
          product: "CNC",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      );

      await appendLocalTrade({
        order_id: order.order_id,
        exchange: "NSE",
        tradingsymbol: stock.tradingsymbol,
        transaction_type: "BUY",
        quantity,
        product: "CNC",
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
      openSymbols.add(stock.tradingsymbol.toUpperCase());
      dailyTradesCount += 1;
      openTradesCount += 1;
      remainingBalance = +(remainingBalance - requiredWithBuffer).toFixed(2);

      console.log(
        `[BreakoutEngine] Entered ${stock.tradingsymbol} x${quantity} @ ₹${entryPrice} (SL: ₹${slPrice}, TP: ₹${tpPrice})`,
      );
    } catch (err) {
      console.error(
        `[BreakoutEngine] Error processing ${stock.tradingsymbol}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  await writeBreakoutStates(states);
}
