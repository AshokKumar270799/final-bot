import { withKiteRetry } from "./kiteAuth";

type MarginSegment = {
  available?: { cash?: number; live_balance?: number };
};

export async function getAvailableEquityBalance(): Promise<number> {
  const raw = await withKiteRetry((kc) => kc.getMargins("equity"));
  const equity = (raw as { equity?: MarginSegment }).equity ?? (raw as unknown as MarginSegment);
  return equity.available?.live_balance ?? equity.available?.cash ?? 0;
}

export async function hasSufficientBalance(
  requiredAmount: number,
  bufferPct = 0.002,
): Promise<{ ok: boolean; available: number; required: number }> {
  const available = await getAvailableEquityBalance();
  const required = +(requiredAmount * (1 + bufferPct)).toFixed(2);
  return {
    ok: available >= required,
    available,
    required,
  };
}

export function calculateBoundedQuantity(
  tradeAmount: number,
  price: number,
  maxBufferPct = 0.05,
): { ok: boolean; quantity: number; orderValue: number; minAmount: number; maxAmount: number } {
  const quantity = Math.max(1, Math.ceil(tradeAmount / price));
  const orderValue = +(quantity * price).toFixed(2);
  const minAmount = tradeAmount;
  const maxAmount = +(tradeAmount * (1 + maxBufferPct)).toFixed(2);

  return {
    ok: orderValue >= minAmount && orderValue <= maxAmount,
    quantity,
    orderValue,
    minAmount,
    maxAmount,
  };
}
