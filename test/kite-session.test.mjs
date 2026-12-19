import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

test("interactive callback, restart, daily cutoff and re-login without broker requests", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kite-session-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = "http://localhost:3000/api/zerodha";
  let now = "2026-12-21T08:30:00+05:30";
  let exchanges = 0;
  const env = { KITE_TRADING_MODE: "options", NODE_ENV: "production",
    ZERODHA_API_KEY: "fake", ZERODHA_API_SECRET: "fake-secret", ZERODHA_REDIRECT_URL: base + "/callback" };
  function load(file, imports = {}) {
    const source = fs.readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const exports = {};
    vm.runInNewContext(outputText, {
      exports, URL, URLSearchParams, Buffer, Response, process: { cwd: () => dir, env },
      Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } },
      require(id) {
        if (id.startsWith("node:")) return process.getBuiltinModule(id);
        assert.ok(id in imports, id);
        return imports[id];
      },
      fetch: async url => {
        if (url === "https://api.kite.trade/session/token") {
          return Response.json({ status: "success", data: { access_token: "mock-" + ++exchanges } });
        }
        assert.equal(url, "https://api.kite.trade/user/profile");
        return Response.json({ status: "success" });
      },
    });
    return exports;
  }
  const lib = load("lib/zerodha");
  const login = load("app/api/zerodha/login/route", { "@/lib/zerodha": lib });
  const callback = load("app/api/zerodha/callback/route", { "@/lib/zerodha": lib });
  const scheduler = () => load("lib/kiteAuth", {
    "./zerodha": lib, "./logger": {}, axios: {}, otplib: {},
    kiteconnect: { KiteConnect: class { setAccessToken(token) { this.token = token; } } },
  });
  async function signIn() {
    const redirect = await login.GET();
    const target = new URL(redirect.headers.get("location"));
    assert.equal(target.origin, "https://kite.zerodha.com");
    const state = new URLSearchParams(target.searchParams.get("redirect_params")).get("state");
    const cookie = redirect.headers.get("set-cookie").split(";")[0];
    const finish = value => callback.GET(new Request(base + "/callback?request_token=test&state=" + value,
      { headers: { cookie } }));
    assert.equal((await finish("wrong")).status, 400);
    assert.equal((await finish(state)).status, 200);
    assert.equal(fs.statSync(path.join(dir, ".zerodha-session.json")).mode & 0o777, 0o600);
  }
  const first = scheduler();
  await assert.rejects(first.ensureAccessToken(), /login disabled/);
  await signIn();
  assert.equal(await first.ensureAccessToken(), "mock-1");
  const restarted = scheduler();
  now = "2026-12-22T05:59:59+05:30";
  assert.equal(await restarted.withKiteRetry(client => client.token), "mock-1");
  now = "2026-12-22T06:00:00+05:30";
  await assert.rejects(restarted.withKiteRetry(() => assert.fail("expired session used")), /login disabled/);
  assert.equal(exchanges, 1);
  await signIn();
  assert.equal(await restarted.ensureAccessToken(), "mock-2");
});
