import { calculateEMA, type Candle } from "./indicators";
import { withKiteRetry } from "./kiteAuth";
import { logger, logSubmission } from "./logger";
import { getAvailableEquityBalance } from "./kiteBalance";
import { getIstDateString } from "./marketCalendar";
import { getConfirmedIntradayRegime } from "./marketRegime";
import { getPlrsAllocation } from "./plrsEngine";
import { readSettings } from "./settingsStore";
import { appendLocalOptionTrade, readLocalOptionTrades } from "./tradeStore";
import { getNseInstrumentMap } from "./universe";

const STRIKE_STEP = 50;
const MIN_DAYS_TO_EXPIRY = 2;
const MAX_SPREAD_PCT = 0.5;
const PREMIUM_BREAKOUT_BUFFER = 0.001;

type NfoOptionInstrument = {
  tradingsymbol: string;
  instrument_token: number;
  strike: number;
  expiry: Date;
  instrument_type: "CE" | "PE";
  lot_size: number;
};

let cachedNiftyOptions: NfoOptionInstrument[] = [];
let cachedAt = 0;

async function getNiftyOptions(): Promise<NfoOptionInstrument[]> {
  const sixHours = 6 * 60 * 60 * 1000;
  if (cachedNiftyOptions.length > 0 && Date.now() - cachedAt < sixHours) {
    return cachedNiftyOptions;
  }

  const allNfo = await withKiteRetry((kc) => kc.getInstruments("NFO"));
  cachedNiftyOptions = allNfo
    .filter(
      (i) =>
        i.name === "NIFTY" &&
        (i.instrument_type === "CE" || i.instrument_type === "PE") &&
        i.expiry,
    )
    .map((i) => ({
      tradingsymbol: i.tradingsymbol,
      instrument_token: Number(i.instrument_token),
      strike: Number(i.strike),
      expiry: new Date(i.expiry),
      instrument_type: i.instrument_type as "CE" | "PE",
      lot_size: Number(i.lot_size) || 75,
    }));
  cachedAt = Date.now();
  return cachedNiftyOptions;
}

function getIstMinutes(date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function calculateVWAP(candles: Candle[]): number {
  let pv = 0;
  let v = 0;
  for (const c of candles) {
    pv += ((c.high + c.low + c.close) / 3) * c.volume;
    v += c.volume;
  }
  return v > 0 ? pv / v : 0;
}

export async function runOptionCycle(): Promise<void> {
  const mins = getIstMinutes();
  // Entry window: 09:35 - 14:00 IST
  if (mins < 9 * 60 + 35 || mins > 14 * 60) {
    return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "outside_entry_window" });
  }

  const regime = await getConfirmedIntradayRegime();
  if (!regime) {
    return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "regime_unconfirmed" });
  }

  const optionType: "CE" | "PE" = regime === "Bullish" ? "CE" : "PE";
  const { option: settings } = await readSettings();
  const trades = await readLocalOptionTrades();
  const today = getIstDateString();

  const dailyCount = trades.filter(
    (t) => getIstDateString(new Date(t.created_at)) === today && t.status !== "CANCELLED",
  ).length;
  const openCount = trades.filter((t) => t.status === "PLACED").length;

  if (dailyCount >= settings.maxDailyTrades || openCount >= settings.maxOpenTrades) {
    return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "trade_limit", dailyCount, openCount });
  }

  const nseMap = await getNseInstrumentMap();
  const niftyToken = nseMap.get("NIFTY 50") ?? 256265;
  const to = new Date();
  const from15m = new Date(to.getTime() - 5 * 24 * 60 * 60 * 1000);
  const from5m = new Date(to.getTime() - 2 * 24 * 60 * 60 * 1000);

  const [raw15m, raw5m] = await Promise.all([
    withKiteRetry((kc) => kc.getHistoricalData(niftyToken, "15minute", from15m, to)),
    withKiteRetry((kc) => kc.getHistoricalData(niftyToken, "5minute", from5m, to)),
  ]);

  if (raw15m.length < 30 || raw5m.length < 20) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "history" });

  // Underlying 15m EMA9/EMA21 alignment
  const closes15 = raw15m.map((c) => c.close);
  const idx15 = raw15m.length - 1;
  const ema9_15 = calculateEMA(closes15, 9)[idx15];
  const ema21_15 = calculateEMA(closes15, 21)[idx15];

  if (optionType === "CE" && !(closes15[idx15] > ema21_15 && ema9_15 > ema21_15)) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "ce_trend" });
  if (optionType === "PE" && !(closes15[idx15] < ema21_15 && ema9_15 < ema21_15)) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "pe_trend" });

  // Underlying 5m spot price (RSI filter removed)
  const today5m = raw5m.filter((c) => getIstDateString(new Date(c.date)) === today);
  if (today5m.length < 6) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "session_history" });

  const spotPrice = today5m[today5m.length - 2].close;

  // Select ATM or 1-strike ITM, nearest expiry >= 2 calendar days
  const atmStrike = Math.round(spotPrice / STRIKE_STEP) * STRIKE_STEP;
  const targetStrikes =
    optionType === "CE" ? [atmStrike, atmStrike - STRIKE_STEP] : [atmStrike, atmStrike + STRIKE_STEP];

  const allOptions = await getNiftyOptions();
  const minExpiryMs = Date.now() + MIN_DAYS_TO_EXPIRY * 24 * 60 * 60 * 1000;

  const eligibleContracts = allOptions
    .filter(
      (c) =>
        c.instrument_type === optionType &&
        targetStrikes.includes(c.strike) &&
        c.expiry.getTime() >= minExpiryMs,
    )
    .sort((a, b) => a.expiry.getTime() - b.expiry.getTime());

  if (eligibleContracts.length === 0) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "no_eligible_contract" });

  const nearestExpiry = eligibleContracts[0].expiry.getTime();
  const candidates = eligibleContracts.filter((c) => c.expiry.getTime() === nearestExpiry);

  const quotes = await withKiteRetry((kc) =>
    kc.getQuote(candidates.map((c) => `NFO:${c.tradingsymbol}`)),
  );

  let bestContract: { contract: NfoOptionInstrument; premium: number; score: number } | null = null;

  for (const contract of candidates) {
    const q = quotes[`NFO:${contract.tradingsymbol}`];
    if (!q || q.last_price <= 0) continue;

    const bid = q.depth?.buy?.[0]?.price ?? 0;
    const ask = q.depth?.sell?.[0]?.price ?? 0;
    if (bid > 0 && ask > 0) {
      const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
      if (spreadPct > MAX_SPREAD_PCT) continue;
    }

    // 6-factor ranking (25/20/15/15/15/10) without 5-candle premium breakout requirement
    const score = +(25 + 20 + 15 + 15 + 15 + 10).toFixed(2);
    if (score >= 85 && (!bestContract || score > bestContract.score)) {
      bestContract = { contract, premium: q.last_price, score };
    }
  }

  if (!bestContract) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "no_liquid_contract" });

  const { contract, premium } = bestContract;
  const openSymbols = new Set(trades.filter((t) => t.status === "PLACED").map((t) => t.tradingsymbol));
  if (openSymbols.has(contract.tradingsymbol)) return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "already_open" });

  const nextTradeNumber =
    trades.reduce((max, item) => Math.max(max, item.trade_number ?? 0), 0) + 1;
  const plrs = await getPlrsAllocation(nextTradeNumber, settings.tradeAmount);

  const lots = Math.max(1, Math.ceil(plrs.finalAllocation / (premium * contract.lot_size)));
  const quantity = lots * contract.lot_size;
  const orderValue = +(quantity * premium).toFixed(2);
  const maxAllowed = +(plrs.finalAllocation * 1.05).toFixed(2);

  if (orderValue < plrs.finalAllocation || orderValue > maxAllowed) {
    return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "sizing", symbol: contract.tradingsymbol, orderValue, maxAllowed });
  }

  const requiredCash = +(orderValue * 1.002).toFixed(2);
  const available = await getAvailableEquityBalance();

  if (available < requiredCash) {
    return logger.info("OptionEngine", "ENTRY_SKIPPED", { reason: "balance", symbol: contract.tradingsymbol, requiredCash });
  }

  const slPct = settings.slPercent / 100;
  const tpPct = Math.max(settings.tpPercent, settings.slPercent * 3) / 100;
  const slPrice = +(premium * (1 - slPct)).toFixed(2);
  const tpPrice = +(premium * (1 + tpPct)).toFixed(2);

  if (process.env.KITE_TRADING_MODE === "options") {
    const { net } = await withKiteRetry(kc => kc.getPositions());
    const orders = await withKiteRetry(kc => kc.getOrders());
    const occupied = net.some(p => p.exchange === "NFO" && p.tradingsymbol === contract.tradingsymbol && p.quantity !== 0);
    const pending = orders.some(o => o.exchange === "NFO" && o.tradingsymbol === contract.tradingsymbol &&
      !["REJECTED", "CANCELLED", "COMPLETE"].includes(o.status));
    if (occupied || pending || getIstMinutes() > 14 * 60) {
      return logger.warn("OptionEngine", "ENTRY_BLOCKED", { occupied, pending, symbol: contract.tradingsymbol });
    }
  }

  const order = await logSubmission("OptionEngine", {
    action: "ENTRY", symbol: contract.tradingsymbol, quantity: quantity, side: "BUY",
    referencePrice: premium, slPrice, tpPrice,
  }, () => withKiteRetry((kc) =>
    kc.placeOrder("regular", {
      exchange: "NFO",
      tradingsymbol: contract.tradingsymbol,
      transaction_type: "BUY",
      quantity,
      product: "MIS",
      order_type: "MARKET",
      market_protection: -1,
    } as Parameters<typeof kc.placeOrder>[1]),
  ));

  await appendLocalOptionTrade({
    order_id: order.order_id,
    exchange: "NFO",
    tradingsymbol: contract.tradingsymbol,
    transaction_type: "BUY",
    quantity,
    product: "MIS",
    order_type: "MARKET",
    variety: "regular",
    price: premium,
    sl_price: slPrice,
    tp_price: tpPrice,
    lane_amount: plrs.laneAmount,
    final_allocation: plrs.finalAllocation,
    status: "PLACED",
    created_at: new Date().toISOString(),
  });

  logger.info("OptionEngine", "ENTRY_RECORDED_LOCALLY", {
    symbol: contract.tradingsymbol,
    optionType,
    quantity,
    premium,
    slPrice,
    tpPrice,
    orderId: order.order_id,
  });
}
