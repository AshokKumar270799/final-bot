import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

export type SwingSettings = {
  slPercent: number;
  tpPercent: number;
  tradeAmount: number;
  maxDailyTrades: number;
  maxOpenTrades: number;
};

export type AppSettings = {
  swing: SwingSettings;
};

const DEFAULT_SETTINGS: AppSettings = {
  swing: {
    slPercent: 2,
    tpPercent: 5,
    tradeAmount: 10000,
    maxDailyTrades: 5,
    maxOpenTrades: 3,
  },
};

export async function readSettings(): Promise<AppSettings> {
  try {
    const raw = await readFile(SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      swing: {
        ...DEFAULT_SETTINGS.swing,
        ...(parsed.swing ?? {}),
      },
    };
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
      return DEFAULT_SETTINGS;
    }
    throw err;
  }
}

export async function writeSwingSettings(swing: SwingSettings): Promise<AppSettings> {
  const current = await readSettings();
  const next: AppSettings = { ...current, swing };

  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${SETTINGS_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(next, null, 2), "utf8");
    await rename(tempFile, SETTINGS_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }

  return next;
}
