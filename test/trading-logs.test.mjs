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

for (const scenario of ["EOD", "partial", "pending", "delayed", "SL", "TP"]) {
  test("options-only monitor: " + scenario, async () => {
    const exits = [], closed = [], errors = [];
    const eod = !["SL", "TP"].includes(scenario);
    const time = eod ? "15:10" : "11:00";
    const globals = {
      process: { env: { KITE_TRADING_MODE: "options" } },
      Date: class extends Date {
        constructor(...args) { super(...(args.length ? args : ["2026-12-18T" + time + ":00+05:30"])); }
      },
    };
    const contract = { exchange: "NFO", product: "MIS", tradingsymbol: "TESTCE", quantity: 50 };
    const entry = { ...contract, order_id: "123", transaction_type: "BUY", status: "COMPLETE",
      filled_quantity: 50, average_price: 100 };
    const broker = {
      getLTP: async () => {
        assert.equal(eod, false);
        return { "NFO:TESTCE": { last_price: scenario === "SL" ? 88 : 135 } };
      },
      getOrders: async () => scenario === "delayed" ? [entry, { ...entry, transaction_type: "SELL",
        tag: "exit123", order_id: "456" }] : [entry],
      getPositions: async () => ({ net: [{ ...contract, quantity: scenario === "partial" ? 25 : 50 }] }),
      placeOrder: async (_, order) => { exits.push(order); return { order_id: "456" }; },
      getOrderHistory: async () => [{ status: scenario === "pending" ? "OPEN" : "COMPLETE",
        filled_quantity: 50, average_price: 101 }],
    };
    const monitor = load("kiteMonitor", {
      "node-cron": {},
      "./logger": { logger: { info() {}, error: (_, event) => errors.push(event) },
        errorFields: () => ({}), logSubmission: (_, details, submit) => submit() },
      "./marketCalendar": { isTradingDayIST: async () => true },
      "./kiteAuth": { withKiteRetry: fn => fn(broker) },
      "./tradeStore": {
        readLocalIntradayTrades: async () => assert.fail("equity monitor started"),
        readLocalOptionTrades: async () => [{ ...entry, status: "PLACED", sl_price: 90, tp_price: 130 }],
        closeLocalOptionTrade: async (_, result) => closed.push(result),
      },
      "./settingsStore": { readSettings: async () => ({ option: { tradeAmount: 10000 } }) },
      "./plrsEngine": { recordPlrsTradeOutcome: async () => {} },
    }, globals);
    await monitor.runIntradayMonitorTick();
    assert.equal(exits.length, ["partial", "delayed"].includes(scenario) ? 0 : 1);
    if (exits.length) assert.equal(exits[0].transaction_type, "SELL");
    if (["pending", "partial"].includes(scenario)) {
      assert.equal(closed.length, 0);
      assert.equal(errors[0], scenario === "pending" ? "EXIT_FILL_UNCONFIRMED" : "EXIT_NEEDS_RECONCILIATION");
    } else {
      assert.equal(closed[0].exit_reason, eod ? "EOD_SQUAREOFF" : scenario);
      assert.equal(closed[0].pnl, 50);
    }
  });
}
