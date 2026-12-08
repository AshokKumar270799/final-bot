import { readFile } from "node:fs/promises";
import path from "node:path";
import { withKiteRetry } from "./kiteAuth";

const DATA_DIR = path.join(process.cwd(), "data");
const NIFTY500_FILE = path.join(DATA_DIR, "nifty500.json");
const CORPORATE_EVENTS_FILE = path.join(DATA_DIR, "corporate-events.json");

export type UniverseInstrument = {
  tradingsymbol: string;
  instrument_token: number;
  name?: string;
};

let cachedNseMap: Map<string, number> | null = null;
let cachedAt = 0;

export async function getNseInstrumentMap(): Promise<Map<string, number>> {
  const oneDayMs = 24 * 60 * 60 * 1000;
  if (cachedNseMap && Date.now() - cachedAt < oneDayMs) {
    return cachedNseMap;
  }

  const instruments = await withKiteRetry((kc) => kc.getInstruments("NSE"));
  const map = new Map<string, number>();
  for (const inst of instruments) {
    const token = Number(inst.instrument_token);
    if (inst.tradingsymbol && Number.isFinite(token) && token > 0) {
      map.set(inst.tradingsymbol.toUpperCase(), token);
    }
  }

  cachedNseMap = map;
  cachedAt = Date.now();
  return map;
}

export async function getNifty500Universe(): Promise<UniverseInstrument[]> {
  const nseMap = await getNseInstrumentMap();

  try {
    const raw = await readFile(NIFTY500_FILE, "utf8");
    const symbols = JSON.parse(raw) as unknown;
    if (Array.isArray(symbols) && symbols.length > 0) {
      return symbols
        .map((s) => String(s).trim().toUpperCase())
        .filter((s) => nseMap.has(s))
        .map((tradingsymbol) => ({
          tradingsymbol,
          instrument_token: nseMap.get(tradingsymbol)!,
        }));
    }
  } catch {
    // Fallback if data/nifty500.json is not yet populated
  }

  // Fallback: top NSE equity symbols from instrument master
  return Array.from(nseMap.entries())
    .filter(([sym]) => !sym.includes("-") && sym.length <= 15)
    .slice(0, 500)
    .map(([tradingsymbol, instrument_token]) => ({
      tradingsymbol,
      instrument_token,
    }));
}

export async function getRestrictedCorporateEventSymbols(): Promise<Set<string>> {
  try {
    const raw = await readFile(CORPORATE_EVENTS_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((s) => String(s).trim().toUpperCase()));
  } catch {
    return new Set();
  }
}
