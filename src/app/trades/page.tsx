"use client";

import { useCallback, useEffect, useState } from "react";
import { UnderConstruction } from "@/components/UnderConstruction";

type TradeTab = "swing" | "intraday" | "option";

type LocalTrade = {
  trade_number: number;
  order_id: string;
  exchange: string;
  tradingsymbol: string;
  transaction_type: "BUY" | "SELL";
  quantity: number;
  product: string;
  order_type: string;
  variety: string;
  price?: number;
  trigger_price?: number;
  sl_price?: number;
  tp_price?: number;
  close_price?: number;
  closed_amount?: number;
  pnl?: number;
  exit_reason?: "SL" | "TP";
  status: string;
  created_at: string;
  updated_at?: string;
};

export default function TradesPage() {
  const [activeTab, setActiveTab] = useState<TradeTab>("swing");
  const [trades, setTrades] = useState<LocalTrade[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    if (activeTab === "option") return;
    setLoading(true);
    setError(null);
    try {
      const endpoint =
        activeTab === "intraday"
          ? "/api/zerodha/trades?type=intraday"
          : "/api/zerodha/trades";
      const res = await fetch(endpoint, { cache: "no-store" });
      const json = (await res.json()) as {
        status: string;
        message?: string;
        data?: LocalTrade[];
      };

      if (!res.ok || json.status !== "ok" || !json.data) {
        throw new Error(json.message ?? "Failed to load trade history.");
      }

      setTrades(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load trade history.");
    } finally {
      setLoading(false);
    }
  }, [activeTab]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Trade History
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Order &amp; trade log
          </p>
        </div>
        {(activeTab === "swing" || activeTab === "intraday") && (
          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={loading}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        )}
      </div>

      <div className="mb-6 flex gap-2 border-b border-zinc-200 dark:border-zinc-800">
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
              className={`border-b-2 px-4 py-2 text-sm font-medium transition ${
                isActive
                  ? "border-zinc-900 text-zinc-900 dark:border-zinc-100 dark:text-zinc-100"
                  : "border-transparent text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeTab === "option" ? (
        <UnderConstruction title="Option Trade History" />
      ) : (
        <>
          {error && (
            <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </div>
          )}

      <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
        <table className="min-w-full divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
          <thead className="bg-zinc-50 text-left text-xs font-medium uppercase text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
            <tr>
              <th className="px-4 py-3">Trade #</th>
              <th className="px-4 py-3">Time</th>
              <th className="px-4 py-3">Symbol</th>
              <th className="px-4 py-3">Side</th>
              <th className="px-4 py-3">Type</th>
              <th className="px-4 py-3">Qty</th>
              <th className="px-4 py-3">Price</th>
              <th className="px-4 py-3">SL</th>
              <th className="px-4 py-3">TP</th>
              <th className="px-4 py-3">Close Price</th>
              <th className="px-4 py-3">Closed Amt</th>
              <th className="px-4 py-3">P&amp;L</th>
              <th className="px-4 py-3">Product</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Order ID</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 bg-white dark:divide-zinc-800 dark:bg-zinc-950">
            {trades.length === 0 ? (
              <tr>
                <td colSpan={15} className="px-4 py-6 text-center text-zinc-500">
                  {loading ? "Loading trade history..." : "No trades recorded yet."}
                </td>
              </tr>
            ) : (
              trades.map((t) => (
                <tr key={t.order_id}>
                  <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    #{t.trade_number}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-zinc-600 dark:text-zinc-400">
                    {new Date(t.created_at).toLocaleString()}
                  </td>
                  <td className="px-4 py-3 font-medium text-zinc-900 dark:text-zinc-100">
                    {t.exchange}:{t.tradingsymbol}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        t.transaction_type === "BUY"
                          ? "font-medium text-emerald-600 dark:text-emerald-400"
                          : "font-medium text-rose-600 dark:text-rose-400"
                      }
                    >
                      {t.transaction_type}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {t.order_type} ({t.variety})
                  </td>
                  <td className="px-4 py-3">{t.quantity}</td>
                  <td className="px-4 py-3">
                    {t.price !== undefined ? `₹${t.price.toFixed(2)}` : "MARKET"}
                  </td>
                  <td className="px-4 py-3 text-rose-600 dark:text-rose-400">
                    {t.sl_price !== undefined ? `₹${t.sl_price.toFixed(2)}` : "-"}
                  </td>
                  <td className="px-4 py-3 text-emerald-600 dark:text-emerald-400">
                    {t.tp_price !== undefined ? `₹${t.tp_price.toFixed(2)}` : "-"}
                  </td>
                  <td className="px-4 py-3">
                    {t.close_price !== undefined ? `₹${t.close_price.toFixed(2)}` : "-"}
                  </td>
                  <td className="px-4 py-3">
                    {t.closed_amount !== undefined ? `₹${t.closed_amount.toFixed(2)}` : "-"}
                  </td>
                  <td className="px-4 py-3">
                    {t.pnl !== undefined ? (
                      <span
                        className={
                          t.pnl >= 0
                            ? "font-medium text-emerald-600 dark:text-emerald-400"
                            : "font-medium text-rose-600 dark:text-rose-400"
                        }
                      >
                        {t.pnl >= 0 ? "+" : ""}₹{t.pnl.toFixed(2)}
                      </span>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className="px-4 py-3">{t.product}</td>
                  <td className="px-4 py-3">
                    <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                      {t.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-zinc-500">{t.order_id}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
        </>
      )}
    </main>
  );
}
