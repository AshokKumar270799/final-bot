import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

// Load only the module under test. No broker, real scheduler or trade storage.
function load(name, imports, globals) {
  const source = fs.readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, ...globals,
    require(id) {
      if (id.startsWith("node:")) return process.getBuiltinModule(id);
      assert.ok(id in imports, id);
      return imports[id];
    },
  });
  return exports;
}

function fixture(time, price) {
  const logs = [], orders = [];
  const capture = line => logs.push(JSON.parse(line));
  const globals = {
    console: { log: capture, warn: capture, error: capture },
    process: { cwd: process.cwd, env: { NODE_ENV: "production" } },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : ["2026-12-18T" + time + ":00+05:30"])); }
    },
  };
  const logger = load("logger", {}, globals);
  const monitor = load("kiteMonitor", {
    "node-cron": {}, "./logger": logger,
    "./marketCalendar": { isTradingDayIST: async () => true },
    "./kiteAuth": { withKiteRetry: fn => fn({
      getLTP: async () => ({ "NSE:TEST": { last_price: price } }),
      placeOrder: async (_, order) => { orders.push(order); return { order_id: "exit" }; },
    }) },
    "./tradeStore": {
      readLocalIntradayTrades: async () => [{
        status: "PLACED", exchange: "NSE", tradingsymbol: "TEST", order_id: "entry",
        transaction_type: "BUY", quantity: 2, price: 100, sl_price: 95, tp_price: 110,
      }],
      readLocalOptionTrades: async () => [],
      closeLocalIntradayTrade: async () => {},
    },
    "./settingsStore": { readSettings: async () => ({ swing: { tradeAmount: 200 } }) },
    "./plrsEngine": { recordPlrsTradeOutcome: async () => {} },
  }, globals);
  return { logger, orders, logs, tick: logger.scheduled("monitor", monitor.runIntradayMonitorTick) };
}

for (const [time, price, reason] of [
  ["15:10", 100, "EOD_SQUAREOFF"], ["12:00", 94, "SL"], ["12:00", 111, "TP"],
]) {
  test(reason + " links the two orders without claiming execution", async () => {
    const { tick, logs, orders } = fixture(time, price);
    await tick();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].transaction_type, "SELL");
    const ack = logs.find(e => e.message === "ORDER_ACKNOWLEDGED");
    assert.equal(ack.exitReason, reason);
    assert.equal(ack.orderId, "exit");
    assert.equal(ack.entryOrderId, "entry");
    assert.equal(ack.fillVerified, false);
    assert.ok(ack.runId && logs.every(e => e.runId === ack.runId));
    assert.ok(logs.some(e => e.message === "EXIT_RECORDED_LOCALLY"));
    assert.ok(!logs.some(e => e.severity === "ERROR"));
  });
}

test("missing EOD quote and normal hold explain why no order was sent", async () => {
  for (const [time, price, event] of [
    ["15:10", 0, "EOD_BLOCKED_NO_QUOTE"], ["12:00", 100, "POSITION_HELD"],
  ]) {
    const { tick, logs, orders } = fixture(time, price);
    await tick();
    assert.equal(orders.length, 0);
    assert.ok(logs.some(e => e.message === event));
  }
});

test("submission errors propagate without logging credentials", async () => {
  const { logger, logs } = fixture("12:00", 100);
  const error = Object.assign(new Error("secret-value"), { code: "ETIMEDOUT" });
  await assert.rejects(logger.logSubmission("test", { access_token: "secret-value" },
    async () => { throw error; }), e => e === error);
  assert.equal(logs.at(-1).errorCode, "ETIMEDOUT");
  assert.ok(!JSON.stringify(logs).includes("secret-value"));
});
