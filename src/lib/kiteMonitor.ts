import cron from "node-cron";
import { withKiteRetry } from "./kiteAuth";
import { closeLocalTrade, readLocalTrades, type LocalTradeRecord } from "./tradeStore";

let isScheduled = false;
let isMonitoring = false;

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

function countTradingDaysBetween(startIso: string, end = new Date()): number {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return 0;
  let count = 0;
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const endUtc = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  while (cursor.getTime() < endUtc) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

function checkExitTrigger(trade: LocalTradeRecord, ltp: number): "SL" | "TP" | "MAX_HOLDING" | null {
  if (countTradingDaysBetween(trade.created_at) >= 15) {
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

export async function runPositionMonitorTick(): Promise<void> {
  if (!isWithinMarketHoursIST()) {
    return;
  }

  if (isMonitoring) {
    return;
  }

  isMonitoring = true;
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

      const exitReason = checkExitTrigger(trade, ltp);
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
    isMonitoring = false;
  }
}

/**
 * Schedules the 2-minute SL/TP monitor during NSE market hours (09:15 - 15:30 IST, Mon-Fri).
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

  console.log("[KiteMonitor] Swing SL/TP monitor scheduled every 2 minutes (09:15-15:30 IST, Mon-Fri).");
}
