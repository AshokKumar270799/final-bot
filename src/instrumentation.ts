export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.KITE_OBSERVE_ONLY === "1") {
      const { logger } = await import("./lib/logger");
      const heartbeat = () => logger.info("System", "OBSERVER_ALIVE", {
        tradingEnabled: false, schedulerEnabled: false,
      });
      heartbeat();
      setInterval(heartbeat, 60_000).unref();
      return;
    }
    const { startKiteTokenScheduler } = await import("./lib/kiteCron");
    const { startKitePositionMonitor } = await import("./lib/kiteMonitor");
    startKiteTokenScheduler();
    startKitePositionMonitor();
  }
}
