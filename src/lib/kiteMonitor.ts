import cron from "node-cron";
import { withKiteRetry } from "./kiteAuth";
import { logger, scheduled, logSubmission, errorFields } from "./logger";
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

async function monitorQuotes(instruments: string[], strategy: string, forceExit: boolean) {
  try {
    return await withKiteRetry((kc) => kc.getLTP(instruments));
  } catch (error) {
    logger.error("KiteMonitor", forceExit ? "EOD_QUOTE_REQUEST_FAILED" : "QUOTE_REQUEST_FAILED", {
      strategy, instruments, ...errorFields(error),
    });
    throw error;
  }
}

async function monitorIntradayPositions(): Promise<void> {
  const trades = await readLocalIntradayTrades();
  const openTrades = trades.filter((t) => t.status === "PLACED");

  const mins = getIstTotalMinutes();
  const forceExit = mins >= 15 * 60 + 10; // Force-exit start time: 15:10 IST
  logger.info("KiteMonitor", forceExit ? "EOD_LOCAL_SCAN" : "LOCAL_POSITION_SCAN", {
    strategy: "intraday", openCount: openTrades.length,
  });
  if (openTrades.length === 0) return;
  const instruments = Array.from(new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)));
  const ltpMap = await monitorQuotes(instruments, "intraday", forceExit);

  for (const trade of openTrades) {
    const key = `${trade.exchange}:${trade.tradingsymbol}`;
    const ltp = ltpMap[key]?.last_price;
    const position = {
      strategy: "intraday", symbol: trade.tradingsymbol, entryOrderId: trade.order_id,
      quantity: trade.quantity, slPrice: trade.sl_price, tpPrice: trade.tp_price, forceExit,
    };
    if (typeof ltp !== "number" || ltp <= 0) {
      logger.error("KiteMonitor", forceExit ? "EOD_BLOCKED_NO_QUOTE" : "MISSING_QUOTE", position);
      continue;
    }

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
    if (!exitReason) {
      logger.info("KiteMonitor", "POSITION_HELD", { ...position, ltp });
      continue;
    }

    const exitSide = trade.transaction_type === "BUY" ? "SELL" : "BUY";
    try {
      const exitOrder = await logSubmission("KiteMonitor", {
        ...position, action: "EXIT", side: exitSide, exitReason, ltp,
      }, () => withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: trade.exchange as "NSE" | "BSE" | "NFO" | "CDS" | "BCD" | "MCX",
          tradingsymbol: trade.tradingsymbol,
          transaction_type: exitSide,
          quantity: trade.quantity,
          product: "MIS",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      ));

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
      logger.info("KiteMonitor", "EXIT_RECORDED_LOCALLY", {
        ...position, exitReason, exitOrderId: exitOrder.order_id, ltp, estimatedPnl: pnl, fillVerified: false,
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
    } catch (err) {
      logger.error("KiteMonitor", "EXIT_PROCESSING_FAILED", { ...position, exitReason, ltp, ...errorFields(err) });
    }
  }
}

async function monitorOptionPositions(): Promise<void> {
  const trades = await readLocalOptionTrades();
  const openTrades = trades.filter((t) => t.status === "PLACED");

  const mins = getIstTotalMinutes();
  const forceExit = mins >= 15 * 60 + 10;
  logger.info("KiteMonitor", forceExit ? "EOD_LOCAL_SCAN" : "LOCAL_POSITION_SCAN", {
    strategy: "option", openCount: openTrades.length,
  });
  if (openTrades.length === 0) return;
  const instruments = Array.from(new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)));
  const ltpMap = await monitorQuotes(instruments, "option", forceExit);

  for (const trade of openTrades) {
    const key = `${trade.exchange}:${trade.tradingsymbol}`;
    const ltp = ltpMap[key]?.last_price;
    const position = {
      strategy: "option", symbol: trade.tradingsymbol, entryOrderId: trade.order_id,
      quantity: trade.quantity, slPrice: trade.sl_price, tpPrice: trade.tp_price, forceExit,
    };
    if (typeof ltp !== "number" || ltp <= 0) {
      logger.error("KiteMonitor", forceExit ? "EOD_BLOCKED_NO_QUOTE" : "MISSING_QUOTE", position);
      continue;
    }

    let exitReason: "SL" | "TP" | "EOD_SQUAREOFF" | null = forceExit ? "EOD_SQUAREOFF" : null;
    if (!exitReason) {
      if (trade.sl_price !== undefined && ltp <= trade.sl_price) exitReason = "SL";
      else if (trade.tp_price !== undefined && ltp >= trade.tp_price) exitReason = "TP";
    }
    if (!exitReason) {
      logger.info("KiteMonitor", "POSITION_HELD", { ...position, ltp });
      continue;
    }

    try {
      const exitOrder = await logSubmission("KiteMonitor", {
        ...position, action: "EXIT", side: "SELL", exitReason, ltp,
      }, () => withKiteRetry((kc) =>
        kc.placeOrder("regular", {
          exchange: "NFO",
          tradingsymbol: trade.tradingsymbol,
          transaction_type: "SELL",
          quantity: trade.quantity,
          product: "MIS",
          order_type: "MARKET",
          market_protection: -1,
        } as Parameters<typeof kc.placeOrder>[1]),
      ));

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
      logger.info("KiteMonitor", "EXIT_RECORDED_LOCALLY", {
        ...position, exitReason, exitOrderId: exitOrder.order_id, ltp, estimatedPnl: pnl, fillVerified: false,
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
    } catch (err) {
      logger.error("KiteMonitor", "EXIT_PROCESSING_FAILED", { ...position, exitReason, ltp, ...errorFields(err) });
    }
  }
}

export async function runIntradayMonitorTick(): Promise<void> {
  if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) {
    return;
  }

  if (isMonitoringIntraday) {
    logger.warn("KiteMonitor", "PREVIOUS_TICK_RUNNING", { monitor: "Intraday" });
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
    logger.warn("KiteMonitor", "PREVIOUS_TICK_RUNNING", { monitor: "Swing" });
    return;
  }

  isMonitoringSwing = true;
  try {
    const trades = await readLocalTrades();
    const openTrades = trades.filter(
      (t) => t.status === "PLACED" && (t.sl_price !== undefined || t.tp_price !== undefined),
    );

    logger.info("KiteMonitor", "LOCAL_POSITION_SCAN", { strategy: "swing", openCount: openTrades.length });
    if (openTrades.length === 0) {
      return;
    }

    const instruments = Array.from(
      new Set(openTrades.map((t) => `${t.exchange}:${t.tradingsymbol}`)),
    );

    const ltpMap = await monitorQuotes(instruments, "swing", false);

    for (const trade of openTrades) {
      const key = `${trade.exchange}:${trade.tradingsymbol}`;
      const quote = ltpMap[key];
      const ltp = quote?.last_price;
      const position = {
        strategy: "swing", symbol: trade.tradingsymbol, entryOrderId: trade.order_id,
        quantity: trade.quantity, slPrice: trade.sl_price, tpPrice: trade.tp_price, forceExit: false,
      };
      if (typeof ltp !== "number" || ltp <= 0) {
        logger.error("KiteMonitor", "MISSING_QUOTE", position);
        continue;
      }

      const exitReason = await checkExitTrigger(trade, ltp);
      if (!exitReason) {
        logger.info("KiteMonitor", "POSITION_HELD", { ...position, ltp });
        continue;
      }

      const exitSide = trade.transaction_type === "BUY" ? "SELL" : "BUY";

      try {
        const exitOrder = await logSubmission("KiteMonitor", {
          ...position, action: "EXIT", side: exitSide, exitReason, ltp,
        }, () => withKiteRetry((kc) =>
          kc.placeOrder("regular", {
            exchange: trade.exchange as "NSE" | "BSE" | "NFO" | "CDS" | "BCD" | "MCX",
            tradingsymbol: trade.tradingsymbol,
            transaction_type: exitSide,
            quantity: trade.quantity,
            product: trade.product as "CNC" | "NRML" | "MIS",
            order_type: "MARKET",
            market_protection: -1,
          } as Parameters<typeof kc.placeOrder>[1]),
        ));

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
        logger.info("KiteMonitor", "EXIT_RECORDED_LOCALLY", {
          ...position, exitReason, exitOrderId: exitOrder.order_id, ltp, estimatedPnl: pnl, fillVerified: false,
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
      } catch (err) {
        logger.error("KiteMonitor", "EXIT_PROCESSING_FAILED", { ...position, exitReason, ltp, ...errorFields(err) });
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
    scheduled("runPositionMonitorTick", runPositionMonitorTick),
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/30 * * * * *",
    scheduled("runIntradayMonitorTick", runIntradayMonitorTick),
    { timezone: "Asia/Kolkata" },
  );

  logger.info("KiteMonitor", "Swing monitor (2m) and Intraday monitor (30s) scheduled (09:15-15:30 IST, Mon-Fri).");
}
