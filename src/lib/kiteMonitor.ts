import cron from "node-cron";
import { withKiteRetry } from "./kiteAuth";
import { countTradingDaysBetween, isTradingDayIST } from "./marketCalendar";
import { recordPlrsTradeOutcome } from "./plrsEngine";
import { readSettings } from "./settingsStore";
import {
  closeLocalIntradayTrade,
  closeLocalOptionTrade,
  closeLocalTrade,
  readLocalIntradayTrades,
  readLocalOptionTrades,
  readLocalTrades,
  type LocalTradeRecord,
} from "./tradeStore";

let isScheduled = false;
let isMonitoringSwing = false;
let isMonitoringIntraday = false;

/**
 * Returns true if the current time in Asia/Kolkata (IST) is between 09:15 and 15:30 (Mon-Fri).
 */
export function isWithinMarketHoursIST(now = new Date()): boolean {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);

  if (weekday === "Sat" || weekday === "Sun") {
    return false;
  }

  const totalMinutes = hour * 60 + minute;
  const marketOpen = 9 * 60 + 15; // 09:15 IST
  const marketClose = 15 * 60 + 30; // 15:30 IST

  return totalMinutes >= marketOpen && totalMinutes <= marketClose;
}

/**
 * Returns true if the current time in Asia/Kolkata (IST) is within the
 * primary entry window: 14:30 (2:30 PM) to 15:05 (3:05 PM) IST, Mon-Fri.
 */
export function isWithinEntryWindowIST(now = new Date()): boolean {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);

  if (weekday === "Sat" || weekday === "Sun") {
    return false;
  }

  const totalMinutes = hour * 60 + minute;
  const entryStart = 14 * 60 + 30; // 14:30 IST (2:30 PM)
  const entryEnd = 15 * 60 + 5; // 15:05 IST (3:05 PM)

  return totalMinutes >= entryStart && totalMinutes <= entryEnd;
}

async function checkExitTrigger(
  trade: LocalTradeRecord,
  ltp: number,
): Promise<"SL" | "TP" | "MAX_HOLDING" | null> {
  if ((await countTradingDaysBetween(trade.created_at)) >= 15) {
    return "MAX_HOLDING";
  }
  if (trade.transaction_type === "BUY") {
    if (trade.sl_price !== undefined && ltp <= trade.sl_price) return "SL";
    if (trade.tp_price !== undefined && ltp >= trade.tp_price) return "TP";
  } else {
    if (trade.sl_price !== undefined && ltp >= trade.sl_price) return "SL";
    if (trade.tp_price !== undefined && ltp <= trade.tp_price) return "TP";
  }
  return null;
}

function getIstTotalMinutes(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

async function monitorIntradayPositions(): Promise<void> {
  const trades = await readLocalIntradayTrades();
  const openTrades = trades.filter((t) => t.status === "PLACED");
  if (openTrades.length === 0) return;

  const mins = getIstTotalMinutes();
  const forceExit = mins >= 15 * 60 + 10; // Force-exit start time: 15:10 IST
  const instruments = Array.from(new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)));
  const ltpMap = await withKiteRetry((kc) => kc.getLTP(instruments));

  for (const trade of openTrades) {
    const key = `${trade.exchange}:${trade.tradingsymbol}`;
    const ltp = ltpMap[key]?.last_price;
    if (typeof ltp !== "number" || ltp <= 0) continue;

    let exitReason: "SL" | "TP" | "EOD_SQUAREOFF" | null = forceExit ? "EOD_SQUAREOFF" : null;
    if (!exitReason) {
      if (trade.transaction_type === "BUY") {
        if (trade.sl_price !== undefined && ltp <= trade.sl_price) exitReason = "SL";
        else if (trade.tp_price !== undefined && ltp >= trade.tp_price) exitReason = "TP";
      } else {
        if (trade.sl_price !== undefined && ltp >= trade.sl_price) exitReason = "SL";
        else if (trade.tp_price !== undefined && ltp <= trade.tp_price) exitReason = "TP";
      }
    }
    if (!exitReason) continue;

    const exitSide = trade.transaction_type === "BUY" ? "SELL" : "BUY";
    try {
      const exitOrder = await withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: trade.exchange as "NSE" | "BSE" | "NFO" | "CDS" | "BCD" | "MCX",
          tradingsymbol: trade.tradingsymbol,
          transaction_type: exitSide,
          quantity: trade.quantity,
          product: "MIS",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      );

      const entryPrice = trade.price ?? ltp;
      const closedAmount = +(ltp * trade.quantity).toFixed(2);
      const pnl = +(
        (trade.transaction_type === "BUY" ? ltp - entryPrice : entryPrice - ltp) *
        trade.quantity
      ).toFixed(2);

      await closeLocalIntradayTrade(trade.order_id, {
        close_price: ltp,
        closed_amount: closedAmount,
        pnl,
        exit_reason: exitReason,
        exit_order_id: exitOrder.order_id,
      });

      const { swing } = await readSettings();
      const laneAmount = trade.lane_amount ?? swing.tradeAmount;
      await recordPlrsTradeOutcome({
        tradeNumber: trade.trade_number,
        laneAmount,
        totalDeployed: trade.final_allocation ?? laneAmount,
        pnl,
        baseCapital: swing.tradeAmount,
        exitReason,
      });
      console.log(`[KiteMonitor] Intraday ${exitReason} for ${key} @ ₹${ltp}, P&L: ₹${pnl}`);
    } catch (err) {
      console.error(`[KiteMonitor] Intraday exit failed for ${key}:`, err instanceof Error ? err.message : err);
    }
  }
}

async function monitorOptionPositions(): Promise<void> {
  const trades = await readLocalOptionTrades();
  const openTrades = trades.filter((t) => t.status === "PLACED");
  if (openTrades.length === 0) return;

  const mins = getIstTotalMinutes();
  const forceExit = mins >= 15 * 60 + 10;
  const instruments = Array.from(new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)));
  const ltpMap = await withKiteRetry((kc) => kc.getLTP(instruments));

  for (const trade of openTrades) {
    const key = `${trade.exchange}:${trade.tradingsymbol}`;
    const ltp = ltpMap[key]?.last_price;
    if (typeof ltp !== "number" || ltp <= 0) continue;

    let exitReason: "SL" | "TP" | "EOD_SQUAREOFF" | null = forceExit ? "EOD_SQUAREOFF" : null;
    if (!exitReason) {
      if (trade.sl_price !== undefined && ltp <= trade.sl_price) exitReason = "SL";
      else if (trade.tp_price !== undefined && ltp >= trade.tp_price) exitReason = "TP";
    }
    if (!exitReason) continue;

    try {
      const exitOrder = await withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: "NFO",
          tradingsymbol: trade.tradingsymbol,
          transaction_type: "SELL",
          quantity: trade.quantity,
          product: "MIS",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      );

      const entryPrice = trade.price ?? ltp;
      const closedAmount = +(ltp * trade.quantity).toFixed(2);
      const pnl = +((ltp - entryPrice) * trade.quantity).toFixed(2);

      await closeLocalOptionTrade(trade.order_id, {
        close_price: ltp,
        closed_amount: closedAmount,
        pnl,
        exit_reason: exitReason,
        exit_order_id: exitOrder.order_id,
      });

      const { option: optSettings } = await readSettings();
      const laneAmount = trade.lane_amount ?? optSettings.tradeAmount;
      await recordPlrsTradeOutcome({
        tradeNumber: trade.trade_number,
        laneAmount,
        totalDeployed: trade.final_allocation ?? laneAmount,
        pnl,
        baseCapital: optSettings.tradeAmount,
        exitReason,
      });
      console.log(`[KiteMonitor] Option ${exitReason} for ${key} @ ₹${ltp}, P&L: ₹${pnl}`);
    } catch (err) {
      console.error(`[KiteMonitor] Option exit failed for ${key}:`, err instanceof Error ? err.message : err);
    }
  }
}

export async function runIntradayMonitorTick(): Promise<void> {
  if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) {
    return;
  }

  if (isMonitoringIntraday) {
    return;
  }

  isMonitoringIntraday = true;
  try {
    await monitorIntradayPositions();
    await monitorOptionPositions();
  } finally {
    isMonitoringIntraday = false;
  }
}

export async function runPositionMonitorTick(): Promise<void> {
  if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) {
    return;
  }

  if (isMonitoringSwing) {
    return;
  }

  isMonitoringSwing = true;
  try {
    const trades = await readLocalTrades();
    const openTrades = trades.filter(
      (t) => t.status === "PLACED" && (t.sl_price !== undefined || t.tp_price !== undefined),
    );

    if (openTrades.length === 0) {
      return;
    }

    const instruments = Array.from(
      new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)),
    );

    const ltpMap = await withKiteRetry((kc) => kc.getLTP(instruments));

    for (const trade of openTrades) {
      const key = `${trade.exchange}:${trade.tradingsymbol}`;
      const quote = ltpMap[key];
      const ltp = quote?.last_price;
      if (typeof ltp !== "number" || ltp <= 0) {
        continue;
      }

      const exitReason = await checkExitTrigger(trade, ltp);
      if (!exitReason) {
        continue;
      }

      const exitSide = trade.transaction_type === "BUY" ? "SELL" : "BUY";

      try {
        const exitOrder = await withKiteRetry((kc) =>
          kc.placeOrder("regular", {
            exchange: trade.exchange as "NSE" | "BSE" | "NFO" | "CDS" | "BCD" | "MCX",
            tradingsymbol: trade.tradingsymbol,
            transaction_type: exitSide,
            quantity: trade.quantity,
            product: trade.product as "CNC" | "NRML" | "MIS",
            order_type: "MARKET",
            market_protection: -1,
          } as Parameters<typeof kc.placeOrder>[1]),
        );

        const entryPrice = trade.price ?? ltp;
        const closedAmount = +(ltp * trade.quantity).toFixed(2);
        const pnl = +(
          (trade.transaction_type === "BUY" ? ltp - entryPrice : entryPrice - ltp) *
          trade.quantity
        ).toFixed(2);

        await closeLocalTrade(trade.order_id, {
          close_price: ltp,
          closed_amount: closedAmount,
          pnl,
          exit_reason: exitReason,
          exit_order_id: exitOrder.order_id,
        });

        const { swing } = await readSettings();
        const laneAmount = trade.lane_amount ?? swing.tradeAmount;
        await recordPlrsTradeOutcome({
          tradeNumber: trade.trade_number,
          laneAmount,
          totalDeployed: trade.final_allocation ?? laneAmount,
          pnl,
          baseCapital: swing.tradeAmount,
          exitReason,
        });

        console.log(
          `[KiteMonitor] ${exitReason} hit for ${key} (Trade #${trade.trade_number}) @ ₹${ltp}. Exit order: ${exitOrder.order_id}, P&L: ₹${pnl}`,
        );
      } catch (err) {
        console.error(
          `[KiteMonitor] Failed to exit ${key} (Trade #${trade.trade_number}):`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  } finally {
    isMonitoringSwing = false;
  }
}

/**
 * Schedules:
 * - Swing SL/TP monitor every 2 minutes (09:15 - 15:30 IST, Mon-Fri)
 * - Intraday SL/TP/EOD monitor every 30 seconds (09:15 - 15:30 IST, Mon-Fri)
 */
export function startKitePositionMonitor(): void {
  if (isScheduled) {
    return;
  }
  isScheduled = true;

  cron.schedule(
    "*/2 * * * 1-5",
    async () => {
      await runPositionMonitorTick();
    },
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/30 * * * * *",
    async () => {
      await runIntradayMonitorTick();
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log("[KiteMonitor] Swing monitor (2m) and Intraday monitor (30s) scheduled (09:15-15:30 IST, Mon-Fri).");
}
