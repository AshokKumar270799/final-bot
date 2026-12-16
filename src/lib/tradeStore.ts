import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data");
const TRADE_FILE = path.join(DATA_DIR, "trade.json");
const INTRADAY_TRADE_FILE = path.join(DATA_DIR, "intraday-trade.json");
const OPTION_TRADE_FILE = path.join(DATA_DIR, "option-trade.json");

export type LocalTradeRecord = {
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
  lane_amount?: number;
  final_allocation?: number;
  close_price?: number;
  closed_amount?: number;
  pnl?: number;
  exit_reason?: "SL" | "TP" | "MAX_HOLDING" | "EOD_SQUAREOFF";
  exit_order_id?: string;
  closed_at?: string;
  status: string;
  created_at: string;
  updated_at?: string;
};

export async function readLocalTrades(): Promise<LocalTradeRecord[]> {
  try {
    const raw = await readFile(TRADE_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const total = parsed.length;
    return (parsed as Partial<LocalTradeRecord>[]).map((item, idx) => ({
      ...(item as LocalTradeRecord),
      trade_number: typeof item.trade_number === "number" ? item.trade_number : total - idx,
    }));
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

export async function readLocalIntradayTrades(): Promise<LocalTradeRecord[]> {
  try {
    const raw = await readFile(INTRADAY_TRADE_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const total = parsed.length;
    return (parsed as Partial<LocalTradeRecord>[]).map((item, idx) => ({
      ...(item as LocalTradeRecord),
      trade_number: typeof item.trade_number === "number" ? item.trade_number : total - idx,
    }));
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function writeLocalIntradayTrades(records: LocalTradeRecord[]): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${INTRADAY_TRADE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(records, null, 2), "utf8");
    await rename(tempFile, INTRADAY_TRADE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function appendLocalIntradayTrade(
  record: Omit<LocalTradeRecord, "trade_number">,
): Promise<void> {
  const existing = await readLocalIntradayTrades();
  const nextNumber =
    existing.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;
  existing.unshift({ ...record, trade_number: nextNumber });
  await writeLocalIntradayTrades(existing);
}

export async function readLocalOptionTrades(): Promise<LocalTradeRecord[]> {
  try {
    const raw = await readFile(OPTION_TRADE_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const total = parsed.length;
    return (parsed as Partial<LocalTradeRecord>[]).map((item, idx) => ({
      ...(item as LocalTradeRecord),
      trade_number: typeof item.trade_number === "number" ? item.trade_number : total - idx,
    }));
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function writeLocalOptionTrades(records: LocalTradeRecord[]): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${OPTION_TRADE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(records, null, 2), "utf8");
    await rename(tempFile, OPTION_TRADE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function appendLocalOptionTrade(
  record: Omit<LocalTradeRecord, "trade_number">,
): Promise<void> {
  const existing = await readLocalOptionTrades();
  const nextNumber =
    existing.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;
  existing.unshift({ ...record, trade_number: nextNumber });
  await writeLocalOptionTrades(existing);
}

export async function closeLocalOptionTrade(
  orderId: string,
  exit: {
    close_price: number;
    closed_amount: number;
    pnl: number;
    exit_reason: "SL" | "TP" | "EOD_SQUAREOFF";
    exit_order_id: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await readLocalOptionTrades();
  const updated = existing.map((item) =>
    item.order_id === orderId
      ? { ...item, ...exit, status: "CLOSED", closed_at: now, updated_at: now }
      : item,
  );
  await writeLocalOptionTrades(updated);
}

export async function closeLocalIntradayTrade(
  orderId: string,
  exit: {
    close_price: number;
    closed_amount: number;
    pnl: number;
    exit_reason: "SL" | "TP" | "EOD_SQUAREOFF";
    exit_order_id: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await readLocalIntradayTrades();
  const updated = existing.map((item) =>
    item.order_id === orderId
      ? { ...item, ...exit, status: "CLOSED", closed_at: now, updated_at: now }
      : item,
  );
  await writeLocalIntradayTrades(updated);
}

export async function getOpenBuySymbols(): Promise<Set<string>> {
  const trades = await readLocalTrades();
  return new Set(
    trades
      .filter((t) => t.status === "PLACED" && t.transaction_type === "BUY")
      .map((t) => t.tradingsymbol.toUpperCase()),
  );
}

export async function isPreviousRoundSlotOpen(): Promise<{
  blocked: boolean;
  nextTradeNumber: number;
  blockingTradeNumber?: number;
}> {
  const trades = await readLocalTrades();
  const nextTradeNumber =
    trades.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;

  if (nextTradeNumber <= 10) {
    return { blocked: false, nextTradeNumber };
  }

  const targetNumber = nextTradeNumber - 10;
  const isBlockingOpen = trades.some(
    (t) => t.trade_number === targetNumber && t.status === "PLACED",
  );

  return isBlockingOpen
    ? { blocked: true, nextTradeNumber, blockingTradeNumber: targetNumber }
    : { blocked: false, nextTradeNumber };
}

async function writeLocalTrades(records: LocalTradeRecord[]): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${TRADE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(records, null, 2), "utf8");
    await rename(tempFile, TRADE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function appendLocalTrade(
  record: Omit<LocalTradeRecord, "trade_number">,
): Promise<void> {
  const existing = await readLocalTrades();
  const nextNumber =
    existing.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;
  existing.unshift({ ...record, trade_number: nextNumber });
  await writeLocalTrades(existing);
}

export async function updateLocalTradeStatus(orderId: string, status: string): Promise<void> {
  const existing = await readLocalTrades();
  const updated = existing.map((item) =>
    item.order_id === orderId
      ? { ...item, status, updated_at: new Date().toISOString() }
      : item,
  );
  await writeLocalTrades(updated);
}

export async function closeLocalTrade(
  orderId: string,
  exit: {
    close_price: number;
    closed_amount: number;
    pnl: number;
    exit_reason: "SL" | "TP" | "MAX_HOLDING";
    exit_order_id: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await readLocalTrades();
  const updated = existing.map((item) =>
    item.order_id === orderId
      ? {
          ...item,
          ...exit,
          status: "CLOSED",
          closed_at: now,
          updated_at: now,
        }
      : item,
  );
  await writeLocalTrades(updated);
}
