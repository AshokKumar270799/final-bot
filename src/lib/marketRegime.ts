import { logger, errorFields } from "./logger";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { calculateADX, calculateEMA, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { getNseInstrumentMap } from "./universe";

const DATA_DIR = path.join(process.cwd(), "data");
const REGIME_FILE = path.join(DATA_DIR, "regime-state.json");

export type MarketRegimeLabel =
  | "Bullish"
  | "Bearish"
  | "Sideways"
  | "Extreme volatility"
  | "Transitioning"
  | "Unknown";

export type RegimeEvaluation = {
  regime: MarketRegimeLabel;
  benchmarkClose: number;
  ema21: number;
  ema50: number;
  ema21SlopePositive: boolean;
  adx: number;
  breadthPercent: number;
  evaluatedAt: string;
};

export type RegimeState = {
  history: RegimeEvaluation[];
  confirmedBullish: boolean;
};

export async function readRegimeState(): Promise<RegimeState> {
  try {
    const raw = await readFile(REGIME_FILE, "utf8");
    const parsed = JSON.parse(raw) as RegimeState;
    if (Array.isArray(parsed.history)) {
      return parsed;
    }
    return { history: [], confirmedBullish: false };
  } catch {
    return { history: [], confirmedBullish: false };
  }
}

async function writeRegimeState(state: RegimeState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${REGIME_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(state, null, 2), "utf8");
    await rename(tempFile, REGIME_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function evaluateMarketRegime(breadthPercent = 65): Promise<RegimeState> {
  try {
    const nseMap = await getNseInstrumentMap();
    const niftyToken = nseMap.get("NIFTY 50") ?? 256265;

    const to = new Date();
    const from = new Date(to.getTime() - 10 * 24 * 60 * 60 * 1000);

    const rawCandles = await withKiteRetry((kc) =>
      kc.getHistoricalData(niftyToken, "15minute", from, to),
    );

    const candles: Candle[] = rawCandles.map((c) => ({
      date: c.date,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    }));

    if (candles.length < 60) {
      logger.warn("Regime", "INSUFFICIENT_HISTORY", { candles: candles.length });
      const state = await readRegimeState();
      return { ...state, confirmedBullish: false };
    }

    const closes = candles.map((c) => c.close);
    const ema21Arr = calculateEMA(closes, 21);
    const ema50Arr = calculateEMA(closes, 50);
    const adxArr = calculateADX(candles, 14);

    const lastIdx = candles.length - 1;
    const benchmarkClose = closes[lastIdx];
    const ema21 = ema21Arr[lastIdx];
    const prevEma21 = ema21Arr[lastIdx - 1];
    const ema50 = ema50Arr[lastIdx];
    const adx = adxArr[lastIdx] ?? 0;
    const ema21SlopePositive = ema21 > prevEma21;

    let regime: MarketRegimeLabel = "Sideways";
    if (
      benchmarkClose > ema21 &&
      ema21 > ema50 &&
      ema21SlopePositive &&
      adx >= 25 &&
      breadthPercent >= 60
    ) {
      regime = "Bullish";
    } else if (benchmarkClose < ema21 && ema21 < ema50 && adx >= 25) {
      regime = "Bearish";
    } else if (adx < 20) {
      regime = "Sideways";
    } else {
      regime = "Transitioning";
    }

    const evaluation: RegimeEvaluation = {
      regime,
      benchmarkClose,
      ema21: +ema21.toFixed(2),
      ema50: +ema50.toFixed(2),
      ema21SlopePositive,
      adx: +adx.toFixed(2),
      breadthPercent,
      evaluatedAt: new Date().toISOString(),
    };

    const prevState = await readRegimeState();
    const history = [...prevState.history, evaluation].slice(-10);
    const lastTwo = history.slice(-2);
    const confirmedBullish =
      lastTwo.length === 2 && lastTwo.every((item) => item.regime === "Bullish");

    const nextState: RegimeState = { history, confirmedBullish };
    await writeRegimeState(nextState);
    logger.info("Regime", "REGIME_EVALUATED", { ...evaluation, confirmedBullish });
    return nextState;
  } catch (err) {
    logger.error("Regime", "EVALUATION_FAILED_USING_PREVIOUS_STATE", errorFields(err));
    const prevState = await readRegimeState();
    return { ...prevState, confirmedBullish: false };
  }
}

export async function isBullishRegimeConfirmed(): Promise<boolean> {
  const state = await readRegimeState();
  return state.confirmedBullish;
}

export async function getConfirmedIntradayRegime(): Promise<"Bullish" | "Bearish" | null> {
  const state = await readRegimeState();
  const latest = state.history[state.history.length - 1];
  if (!latest) return null;
  if (process.env.KITE_TRADING_MODE === "options") {
    const age = Date.now() - Date.parse(latest.evaluatedAt);
    if (!Number.isFinite(age) || age < 0 || age > 20 * 60_000) {
      logger.warn("Regime", "STALE_REGIME_ENTRY_BLOCKED");
      return null;
    }
  }
  if (latest.regime === "Bullish") return "Bullish";
  if (latest.regime === "Bearish") return "Bearish";
  return null;
}
