export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startKiteTokenScheduler } = await import("./lib/kiteCron");
    const { startKitePositionMonitor } = await import("./lib/kiteMonitor");
    startKiteTokenScheduler();
    startKitePositionMonitor();
  }
}
