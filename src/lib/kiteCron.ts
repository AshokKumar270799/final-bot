import cron from "node-cron";
import { runBreakoutRetestCycle } from "./breakoutEngine";
import { runIntradayCycle } from "./intradayEngine";
import { generateFreshAccessToken } from "./kiteAuth";
import { isWithinMarketHoursIST } from "./kiteMonitor";
import { isTradingDayIST, refreshHolidaysFromNse, verifyMarketOpenToday } from "./marketCalendar";
import { evaluateMarketRegime } from "./marketRegime";
import { runOptionCycle } from "./optionEngine";
import { runPreMarketScanner } from "./stockScanner";

let isScheduled = false;
let isRefreshing = false;

/**
 * Schedules the daily pre-market Zerodha Kite token refresh at 8:30 AM IST (Mon-Fri),
 * well after the 6:00 AM IST reset and before the 9:15 AM IST market open.
 */
export function startKiteTokenScheduler(): void {
  if (isScheduled) {
    return;
  }
  isScheduled = true;

  cron.schedule(
    "30 8 * * 1-5",
    async () => {
      if (!(await isTradingDayIST())) return;
      if (isRefreshing) {
        return;
      }
      isRefreshing = true;
      try {
        await generateFreshAccessToken();
      } catch (err) {
        console.error("[KiteCron] Scheduled token refresh failed:", err);
      } finally {
        isRefreshing = false;
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log("[KiteCron] Pre-market token refresh scheduled for 08:30 IST (Mon-Fri).");

  cron.schedule(
    "45 8 * * 1-5",
    async () => {
      if (!(await isTradingDayIST())) return;
      try {
        await runPreMarketScanner();
      } catch (err) {
        console.error("[KiteCron] Pre-market scanner failed:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "16 9 * * 1-5",
    async () => {
      await verifyMarketOpenToday();
    },
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "0 7 1 * *",
    async () => {
      await refreshHolidaysFromNse();
    },
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/15 9-15 * * 1-5",
    async () => {
      if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) return;
      try {
        await evaluateMarketRegime();
        await runBreakoutRetestCycle();
      } catch (err) {
        console.error("[KiteCron] 15m strategy cycle failed:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/5 9-15 * * 1-5",
    async () => {
      if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) return;
      try {
        await runIntradayCycle();
        await runOptionCycle();
      } catch (err) {
        console.error("[KiteCron] 5m Intraday/Option cycle failed:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log("[KiteCron] Pre-market scanner (08:45 IST), 15m Swing, and 5m Intraday cycles scheduled.");
}
