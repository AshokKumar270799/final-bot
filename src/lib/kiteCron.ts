import { logger, scheduled } from "./logger";
import cron from "node-cron";
// import { runBreakoutRetestCycle } from "./breakoutEngine";
// import { runIntradayCycle } from "./intradayEngine";
import { ensureAccessToken, generateFreshAccessToken } from "./kiteAuth";
import { isWithinMarketHoursIST } from "./kiteMonitor";
import { isTradingDayIST, refreshHolidaysFromNse, verifyMarketOpenToday } from "./marketCalendar";
import { evaluateMarketRegime } from "./marketRegime";
import { runOptionCycle } from "./optionEngine";
// import { runPreMarketScanner } from "./stockScanner";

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
    scheduled("auth", async () => {
      if (!(await isTradingDayIST())) return logger.info("Scheduler", "NON_TRADING_DAY");
      if (process.env.KITE_TRADING_MODE === "options") {
        logger.info("Scheduler", "CHECK_MANUAL_KITE_SESSION");
        await ensureAccessToken();
        return;
      }
      if (isRefreshing) {
        logger.warn("Scheduler", "REFRESH_ALREADY_RUNNING");
        return;
      }
      isRefreshing = true;
      try {
        logger.info("Scheduler", "STEP_STARTED", { step: "generateFreshAccessToken" });
        await generateFreshAccessToken();
        logger.info("Scheduler", "STEP_RETURNED", { step: "generateFreshAccessToken" });
      } finally {
        isRefreshing = false;
      }
    }),
    { timezone: "Asia/Kolkata" },
  );

  logger.info("Scheduler", "AUTH_CHECK_SCHEDULED", { timeIST: "08:30" });

  // Disabled: Swing trading paused (Option trading active)
  // cron.schedule(
  //   "45 8 * * 1-5",
  //   scheduled("scanner", async () => {
  //     if (!(await isTradingDayIST())) return logger.info("Scheduler", "NON_TRADING_DAY");
  //     logger.info("Scheduler", "STEP_STARTED", { step: "runPreMarketScanner" });
  //     await runPreMarketScanner();
  //     logger.info("Scheduler", "STEP_RETURNED", { step: "runPreMarketScanner" });
  //   }),
  //   { timezone: "Asia/Kolkata" },
  // );

  cron.schedule(
    "16 9 * * 1-5",
    scheduled("market_check", async () => {
      logger.info("Scheduler", "STEP_STARTED", { step: "verifyMarketOpenToday" });
      await verifyMarketOpenToday();
      logger.info("Scheduler", "STEP_RETURNED", { step: "verifyMarketOpenToday" });
    }),
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "0 7 1 * *",
    scheduled("holidays", async () => {
      logger.info("Scheduler", "STEP_STARTED", { step: "refreshHolidaysFromNse" });
      await refreshHolidaysFromNse();
      logger.info("Scheduler", "STEP_RETURNED", { step: "refreshHolidaysFromNse" });
    }),
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/15 9-15 * * 1-5",
    scheduled("swing", async () => {
      if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) return;
      logger.info("Scheduler", "STEP_STARTED", { step: "evaluateMarketRegime" });
      await evaluateMarketRegime();
      logger.info("Scheduler", "STEP_RETURNED", { step: "evaluateMarketRegime" });
      // Disabled: Swing Breakout+Retest paused (Option trading active)
      // logger.info("Scheduler", "STEP_STARTED", { step: "runBreakoutRetestCycle" });
      // await runBreakoutRetestCycle();
      // logger.info("Scheduler", "STEP_RETURNED", { step: "runBreakoutRetestCycle" });
    }),
    { timezone: "Asia/Kolkata" },
  );

  cron.schedule(
    "*/5 9-15 * * 1-5",
    scheduled("intraday_options", async () => {
      if (!(await isTradingDayIST()) || !isWithinMarketHoursIST()) return;
      // Disabled: Intraday trading paused (Option trading active)
      // logger.info("Scheduler", "STEP_STARTED", { step: "runIntradayCycle" });
      // await runIntradayCycle();
      // logger.info("Scheduler", "STEP_RETURNED", { step: "runIntradayCycle" });
      logger.info("Scheduler", "STEP_STARTED", { step: "runOptionCycle" });
      await runOptionCycle();
      logger.info("Scheduler", "STEP_RETURNED", { step: "runOptionCycle" });
    }),
    { timezone: "Asia/Kolkata" },
  );

  logger.info("Scheduler", "OPTIONS_SCHEDULED", { regimeMinutes: 15, entryMinutes: 5 });
}
