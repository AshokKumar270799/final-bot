"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { UnderConstruction } from "@/components/UnderConstruction";

type RoundTab = "swing" | "intraday" | "option";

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
  status: string;
  created_at: string;
};

type RoundGroup = {
  roundNumber: number;
  trades: LocalTrade[];
  buyCount: number;
  sellCount: number;
  totalQty: number;
  isComplete: boolean;
};

const TRADES_PER_ROUND = 10;

export default function RoundHistoryPage() {
  const [activeTab, setActiveTab] = useState<RoundTab>("swing");
  const [trades, setTrades] = useState<LocalTrade[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadRounds = useCallback(async () => {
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
        throw new Error(json.message ?? "Failed to load round history.");
      }

      setTrades(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load round history.");
    } finally {
      setLoading(false);
    }
  }, [activeTab]);

  useEffect(() => {
    void loadRounds();
  }, [loadRounds]);

  const rounds = useMemo<RoundGroup[]>(() => {
    const groups = new Map<number, LocalTrade[]>();

    for (const trade of trades) {
      const roundNumber = Math.ceil(trade.trade_number / TRADES_PER_ROUND);
      const list = groups.get(roundNumber) ?? [];
      list.push(trade);
      groups.set(roundNumber, list);
    }

    return Array.from(groups.entries())
      .sort(([a], [b]) => b - a)
      .map(([roundNumber, roundTrades]) => {
        const sorted = [...roundTrades].sort((a, b) => b.trade_number - a.trade_number);
        return {
          roundNumber,
          trades: sorted,
          buyCount: sorted.filter((t) => t.transaction_type === "BUY").length,
          sellCount: sorted.filter((t) => t.transaction_type === "SELL").length,
          totalQty: sorted.reduce((sum, t) => sum + t.quantity, 0),
          isComplete: sorted.length >= TRADES_PER_ROUND,
        };
      });
  }, [trades]);

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Round History
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Every {TRADES_PER_ROUND} trades form a single round
          </p>
        </div>
        {(activeTab === "swing" || activeTab === "intraday") && (
          <button
            type="button"
            onClick={() => void loadRounds()}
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
        <UnderConstruction title="Option Round History" />
      ) : (
        <>
          {error && (
            <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </div>
          )}

          {rounds.length === 0 ? (
            <div className="rounded-xl border border-zinc-200 bg-white px-6 py-10 text-center text-sm text-zinc-500 dark:border-zinc-800 dark:bg-zinc-950">
              {loading ? "Loading round history..." : "No rounds recorded yet."}
            </div>
          ) : (
            <div className="space-y-6">
              {rounds.map((round) => (
                <section
                  key={round.roundNumber}
                  className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950"
                >
                  <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-200 bg-zinc-50/70 px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
                    <div className="flex items-center gap-3">
                      <span className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                        Round #{round.roundNumber}
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                          round.isComplete
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                            : "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                        }`}
                      >
                        {round.isComplete
                          ? `Completed (${round.trades.length}/${TRADES_PER_ROUND})`
                          : `In Progress (${round.trades.length}/${TRADES_PER_ROUND})`}
                      </span>
                    </div>

                    <div className="flex items-center gap-4 text-xs text-zinc-600 dark:text-zinc-400">
                      <span>BUY: {round.buyCount}</span>
                      <span>SELL: {round.sellCount}</span>
                      <span>Total Qty: {round.totalQty}</span>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
                      <thead className="text-left text-xs font-medium uppercase text-zinc-500 dark:text-zinc-400">
                        <tr>
                          <th className="px-4 py-2.5">Trade #</th>
                          <th className="px-4 py-2.5">Time</th>
                          <th className="px-4 py-2.5">Symbol</th>
                          <th className="px-4 py-2.5">Side</th>
                          <th className="px-4 py-2.5">Qty</th>
                          <th className="px-4 py-2.5">Price</th>
                          <th className="px-4 py-2.5">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                        {round.trades.map((t) => (
                          <tr key={t.order_id}>
                            <td className="px-4 py-2.5 font-mono text-xs font-medium text-zinc-700 dark:text-zinc-300">
                              #{t.trade_number}
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5 text-zinc-600 dark:text-zinc-400">
                              {new Date(t.created_at).toLocaleString()}
                            </td>
                            <td className="px-4 py-2.5 font-medium text-zinc-900 dark:text-zinc-100">
                              {t.exchange}:{t.tradingsymbol}
                            </td>
                            <td className="px-4 py-2.5">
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
                            <td className="px-4 py-2.5">{t.quantity}</td>
                            <td className="px-4 py-2.5">
                              {t.price !== undefined ? `₹${t.price.toFixed(2)}` : "MARKET"}
                            </td>
                            <td className="px-4 py-2.5">
                              <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                                {t.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </main>
  );
}
