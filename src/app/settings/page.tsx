"use client";

import { useEffect, useState } from "react";
import { UnderConstruction } from "@/components/UnderConstruction";

import type { AppSettings, SwingSettings } from "@/lib/settingsStore";

type SettingsTab = "swing" | "intraday" | "option";

const defaultSettings: SwingSettings = {
  slPercent: 2,
  tpPercent: 5,
  tradeAmount: 10000,
  maxDailyTrades: 5,
  maxOpenTrades: 3,
};

export default function SettingsPage() {
  const [activeTab, setActiveTab] = useState<SettingsTab>("swing");
  const [forms, setForms] = useState<AppSettings>({
    swing: defaultSettings,
    intraday: defaultSettings,
  });
  const mode = activeTab === "intraday" ? "intraday" : "swing";
  const modeLabel = mode === "intraday" ? "Intraday" : "Swing";
  const form = forms[mode];

  function setForm(next: SwingSettings) {
    setForms((current) => ({ ...current, [mode]: next }));
  }

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ mode: "swing" | "intraday"; type: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    async function load() {
      try {
        const res = await fetch("/api/settings", { cache: "no-store" });
        const json = (await res.json()) as {
          status: string;
          data?: AppSettings;
        };
        if (res.ok && json.status === "ok" && json.data) {
          setForms(json.data);
        }
      } finally {
        setLoading(false);
      }
    }
    void load();
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, mode }),
      });
      const json = (await res.json()) as { status: string; message?: string };
      if (!res.ok || json.status !== "ok") {
        throw new Error(json.message ?? "Failed to save settings.");
      }
      setMessage({ mode, type: "ok", text: `${modeLabel} settings saved.` });
    } catch (err) {
      setMessage({
        mode,
        type: "error",
        text: err instanceof Error ? err.message : "Failed to save settings.",
      });
    } finally {
      setSaving(false);
    }
  }

  const riskReward =
    form.slPercent > 0 ? (form.tpPercent / form.slPercent).toFixed(2) : "∞";

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Settings
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Configure risk parameters, capital allocation, and trade limits
          </p>
        </div>

        <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 dark:border-zinc-800 dark:bg-zinc-900">
          {(
            [
              { id: "swing", label: "Swing" },
              { id: "intraday", label: "Intraday" },
              { id: "option", label: "Option" },
            ] as const
          ).map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`rounded-lg px-4 py-1.5 text-sm font-medium transition ${
                  isActive
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === "option" ? (
        <UnderConstruction title="Option Settings" />
      ) : (
        <form onSubmit={handleSubmit} className="space-y-6">
          {message?.mode === mode && (
            <div
              className={`rounded-xl border px-4 py-3 text-sm font-medium ${
                message.type === "ok"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "border-red-200 bg-red-50 text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
              }`}
            >
              {message.text}
            </div>
          )}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="rounded-2xl border border-zinc-200 bg-white p-6 shadow-xs dark:border-zinc-800 dark:bg-zinc-950">
              <div className="mb-5 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                    Risk Management
                  </h2>
                  <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                    Default stop-loss and target percentages per trade
                  </p>
                </div>
                <span className="rounded-full bg-zinc-100 px-3 py-1 text-xs font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  R:R 1:{riskReward}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="block">
                  <span className="flex items-center justify-between text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    <span>Stop Loss (SL %)</span>
                    <span className="text-rose-600 dark:text-rose-400">Risk</span>
                  </span>
                  <div className="relative mt-1.5">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      disabled={loading}
                      value={form.slPercent}
                      onChange={(e) => setForm({ ...form, slPercent: Number(e.target.value) })}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/50 px-3.5 py-2.5 pr-8 text-sm font-medium text-zinc-900 outline-none transition focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-900"
                    />
                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-zinc-400">
                      %
                    </span>
                  </div>
                </label>

                <label className="block">
                  <span className="flex items-center justify-between text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    <span>Take Profit (TP %)</span>
                    <span className="text-emerald-600 dark:text-emerald-400">Target</span>
                  </span>
                  <div className="relative mt-1.5">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      disabled={loading}
                      value={form.tpPercent}
                      onChange={(e) => setForm({ ...form, tpPercent: Number(e.target.value) })}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/50 px-3.5 py-2.5 pr-8 text-sm font-medium text-zinc-900 outline-none transition focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-900"
                    />
                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-zinc-400">
                      %
                    </span>
                  </div>
                </label>
              </div>
            </section>

            <section className="rounded-2xl border border-zinc-200 bg-white p-6 shadow-xs dark:border-zinc-800 dark:bg-zinc-950">
              <div className="mb-5">
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  Capital &amp; Limits
                </h2>
                <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  Position sizing and concurrency guardrails
                </p>
              </div>

              <div className="space-y-4">
                <label className="block">
                  <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    Trade Amount
                  </span>
                  <div className="relative mt-1.5">
                    <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-zinc-400">
                      ₹
                    </span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      disabled={loading}
                      value={form.tradeAmount}
                      onChange={(e) => setForm({ ...form, tradeAmount: Number(e.target.value) })}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/50 py-2.5 pl-8 pr-3.5 text-sm font-medium text-zinc-900 outline-none transition focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-900"
                    />
                  </div>
                </label>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      Maximum Daily Trades
                    </span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      disabled={loading}
                      value={form.maxDailyTrades}
                      onChange={(e) => setForm({ ...form, maxDailyTrades: Number(e.target.value) })}
                      className="mt-1.5 w-full rounded-xl border border-zinc-200 bg-zinc-50/50 px-3.5 py-2.5 text-sm font-medium text-zinc-900 outline-none transition focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-900"
                    />
                  </label>

                  <label className="block">
                    <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      Maximum Open Trades
                    </span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      disabled={loading}
                      value={form.maxOpenTrades}
                      onChange={(e) => setForm({ ...form, maxOpenTrades: Number(e.target.value) })}
                      className="mt-1.5 w-full rounded-xl border border-zinc-200 bg-zinc-50/50 px-3.5 py-2.5 text-sm font-medium text-zinc-900 outline-none transition focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-900"
                    />
                  </label>
                </div>
              </div>
            </section>
          </div>

          <div className="flex items-center justify-end">
            <button
              type="submit"
              disabled={loading || saving}
              className="rounded-xl bg-zinc-900 px-6 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              {saving ? "Saving..." : `Save ${modeLabel} Settings`}
            </button>
          </div>
        </form>
      )}
    </main>
  );
}
