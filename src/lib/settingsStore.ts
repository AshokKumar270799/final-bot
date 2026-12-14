import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const INTRADAY_SETTINGS_FILE = path.join(DATA_DIR, "intraday-settings.json");

export type SwingSettings = {
  slPercent: number;
  tpPercent: number;
  tradeAmount: number;
  maxDailyTrades: number;
  maxOpenTrades: number;
};

export type TradingMode = "swing" | "intraday";

export type AppSettings = {
  swing: SwingSettings;
  intraday: SwingSettings;
};

const DEFAULT_TRADE_SETTINGS: SwingSettings = {
  slPercent: 2,
  tpPercent: 5,
  tradeAmount: 10000,
  maxDailyTrades: 5,
  maxOpenTrades: 3,
};

async function readTradeSettings(file: string, mode: TradingMode): Promise<SwingSettings> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return { ...DEFAULT_TRADE_SETTINGS, ...parsed[mode] };
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
      return { ...DEFAULT_TRADE_SETTINGS };
    }
    throw err;
  }
}

export async function readSettings(): Promise<AppSettings> {
  const [swing, intraday] = await Promise.all([
    readTradeSettings(SETTINGS_FILE, "swing"),
    readTradeSettings(INTRADAY_SETTINGS_FILE, "intraday"),
  ]);
  return { swing, intraday };
}

export async function writeTradeSettings(
  mode: TradingMode,
  settings: SwingSettings,
): Promise<AppSettings> {
  const file = mode === "swing" ? SETTINGS_FILE : INTRADAY_SETTINGS_FILE;

  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify({ [mode]: settings }, null, 2), "utf8");
    await rename(tempFile, file);
  } finally {
    await rm(tempFile, { force: true });
  }

  return readSettings();
}
