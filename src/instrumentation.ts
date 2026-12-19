export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const optionsOnly = process.env.KITE_TRADING_MODE === "options";
    if (process.env.KITE_OBSERVE_ONLY === "1" || optionsOnly) {
      const { logger } = await import("./lib/logger");
      const heartbeat = () => logger.info("System", optionsOnly ? "OPTIONS_SCHEDULER_ALIVE" : "OBSERVER_ALIVE", {
        tradingEnabled: optionsOnly, schedulerEnabled: optionsOnly, manualOrdersEnabled: false,
      });
      heartbeat();
      setInterval(heartbeat, 60_000).unref();
      if (!optionsOnly) return;
    }
    const { startKiteTokenScheduler } = await import("./lib/kiteCron");
    const { startKitePositionMonitor } = await import("./lib/kiteMonitor");
    startKiteTokenScheduler();
    startKitePositionMonitor();
  }
}
