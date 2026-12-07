import cron from "node-cron";
import { generateFreshAccessToken } from "./kiteAuth";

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
}
