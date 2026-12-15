import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const INTRADAY_SETTINGS_FILE = path.join(DATA_DIR, "intraday-settings.json");
const OPTION_SETTINGS_FILE = path.join(DATA_DIR, "option-settings.json");

export type SwingSettings = {
  slPercent: number;
  tpPercent: number;
  tradeAmount: number;
  maxDailyTrades: number;
  maxOpenTrades: number;
};

export type TradingMode = "swing" | "intraday" | "option";

export type AppSettings = {
  swing: SwingSettings;
  intraday: SwingSettings;
  option: SwingSettings;
};

const DEFAULT_TRADE_SETTINGS: SwingSettings = {
  slPercent: 2,
  tpPercent: 5,
  tradeAmount: 10000,
  maxDailyTrades: 5,
  maxOpenTrades: 3,
};

const DEFAULT_OPTION_SETTINGS: SwingSettings = {
  slPercent: 10,
  tpPercent: 30,
  tradeAmount: 15000,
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
  const [swing, intraday, option] = await Promise.all([
    readTradeSettings(SETTINGS_FILE, "swing"),
    readTradeSettings(INTRADAY_SETTINGS_FILE, "intraday"),
    readTradeSettings(OPTION_SETTINGS_FILE, "option").then((s) =>
      s.slPercent === DEFAULT_TRADE_SETTINGS.slPercent && s.tpPercent === DEFAULT_TRADE_SETTINGS.tpPercent
        ? DEFAULT_OPTION_SETTINGS
        : s,
    ),
  ]);
  return { swing, intraday, option };
}

export async function writeTradeSettings(
  mode: TradingMode,
  settings: SwingSettings,
): Promise<AppSettings> {
  const file =
    mode === "swing"
      ? SETTINGS_FILE
      : mode === "intraday"
        ? INTRADAY_SETTINGS_FILE
        : OPTION_SETTINGS_FILE;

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
