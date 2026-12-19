import { NextResponse } from "next/server";
import { withKiteRetry } from "@/lib/kiteAuth";
import { calculateBoundedQuantity, hasSufficientBalance } from "@/lib/kiteBalance";
import { isWithinEntryWindowIST } from "@/lib/kiteMonitor";
import { readSettings } from "@/lib/settingsStore";
import {
  appendLocalTrade,
  getOpenBuySymbols,
  isPreviousRoundSlotOpen,
  updateLocalTradeStatus,
} from "@/lib/tradeStore";

type OrderRequestBody = {
  exchange?: "NSE" | "BSE" | "NFO" | "CDS" | "BCD" | "MCX";
  tradingsymbol?: string;
  transaction_type?: "BUY" | "SELL";
  quantity?: number;
  product?: "CNC" | "NRML" | "MIS";
  order_type?: "MARKET" | "LIMIT" | "SL" | "SL-M";
  price?: number;
  trigger_price?: number;
  validity?: "DAY" | "IOC" | "TTL";
  tag?: string;
};

export async function POST(request: Request) {
  if (process.env.KITE_OBSERVE_ONLY === "1" || process.env.KITE_TRADING_MODE === "options") {
    return Response.json({ error: "Manual orders disabled" }, { status: 403 });
  }
  let body: OrderRequestBody;
  try {
    body = (await request.json()) as OrderRequestBody;
  } catch {
    return NextResponse.json(
      { status: "error", message: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  const exchange = body.exchange ?? "NSE";
  const tradingsymbol = body.tradingsymbol?.trim().toUpperCase();
  const transaction_type = body.transaction_type;
  const product = body.product ?? "CNC";
  const order_type = body.order_type ?? "MARKET";

  if (product === "CNC" && !isWithinEntryWindowIST()) {
    return NextResponse.json(
      {
        status: "error",
        message: "Swing trade placement (CNC) is only allowed between 2:30 PM and 3:05 PM IST (Mon-Fri).",
      },
      { status: 403 },
    );
  }

  const { swing } = await readSettings();
  let quantity = body.quantity !== undefined ? Number(body.quantity) : 0;

  if ((!Number.isInteger(quantity) || quantity <= 0) && typeof body.price === "number" && body.price > 0) {
    const sizing = calculateBoundedQuantity(swing.tradeAmount, body.price);
    if (!sizing.ok) {
      return NextResponse.json(
        {
          status: "error",
          message: `Order value ₹${sizing.orderValue} exceeds allowed range [₹${sizing.minAmount}, ₹${sizing.maxAmount}].`,
        },
        { status: 400 },
      );
    }
    quantity = sizing.quantity;
  }

  if (!tradingsymbol || !transaction_type || !Number.isInteger(quantity) || quantity <= 0) {
    return NextResponse.json(
      {
        status: "error",
        message:
          "Required fields: tradingsymbol (e.g. 'ITC'), transaction_type ('BUY' | 'SELL'), and positive integer quantity (or price to auto-size from Trade Amount).",
      },
      { status: 400 },
    );
  }

  if ((order_type === "LIMIT" || order_type === "SL") && (!body.price || body.price <= 0)) {
    return NextResponse.json(
      { status: "error", message: `price is required for ${order_type} orders.` },
      { status: 400 },
    );
  }

  try {
    if (transaction_type === "BUY") {
      const openSymbols = await getOpenBuySymbols();
      if (openSymbols.has(tradingsymbol)) {
        return NextResponse.json(
          {
            status: "error",
            message: `Open trade already exists for ${exchange}:${tradingsymbol}.`,
          },
          { status: 409 },
        );
      }

      const slotCheck = await isPreviousRoundSlotOpen();
      if (slotCheck.blocked) {
        return NextResponse.json(
          {
            status: "error",
            message: `Cannot place Trade #${slotCheck.nextTradeNumber} while Trade #${slotCheck.blockingTradeNumber} is still open.`,
          },
          { status: 409 },
        );
      }

      let unitPrice = typeof body.price === "number" && body.price > 0 ? body.price : 0;
      if (unitPrice <= 0) {
        const key = `${exchange}:${tradingsymbol}`;
        const ltpMap = await withKiteRetry((kc) => kc.getLTP([key]));
        unitPrice = ltpMap[key]?.last_price ?? 0;
      }

      const estimatedAmount = unitPrice > 0 ? quantity * unitPrice : swing.tradeAmount;
      const balanceCheck = await hasSufficientBalance(estimatedAmount);
      if (!balanceCheck.ok) {
        return NextResponse.json(
          {
            status: "error",
            message: `Insufficient balance: available ₹${balanceCheck.available.toFixed(2)}, required ₹${balanceCheck.required.toFixed(2)}.`,
          },
          { status: 400 },
        );
      }
    }

    const result = await withKiteRetry((kc) =>
      kc.placeOrder("regular", {
        exchange,
        tradingsymbol,
        transaction_type,
        quantity,
        product,
        order_type,
        ...(body.price !== undefined ? { price: body.price } : {}),
        ...(body.trigger_price !== undefined ? { trigger_price: body.trigger_price } : {}),
        ...(body.validity ? { validity: body.validity } : {}),
        ...(body.tag ? { tag: body.tag } : {}),
      }),
    );

    let slPrice: number | undefined;
    let tpPrice: number | undefined;

    if (typeof body.price === "number" && body.price > 0) {
      const slFactor = swing.slPercent / 100;
      const tpFactor = swing.tpPercent / 100;
      if (transaction_type === "BUY") {
        slPrice = +(body.price * (1 - slFactor)).toFixed(2);
        tpPrice = +(body.price * (1 + tpFactor)).toFixed(2);
      } else {
        slPrice = +(body.price * (1 + slFactor)).toFixed(2);
        tpPrice = +(body.price * (1 - tpFactor)).toFixed(2);
      }
    }

    await appendLocalTrade({
      order_id: result.order_id,
      exchange,
      tradingsymbol,
      transaction_type,
      quantity,
      product,
      order_type,
      variety: "regular",
      ...(body.price !== undefined ? { price: body.price } : {}),
      ...(body.trigger_price !== undefined ? { trigger_price: body.trigger_price } : {}),
      ...(slPrice !== undefined ? { sl_price: slPrice } : {}),
      ...(tpPrice !== undefined ? { tp_price: tpPrice } : {}),
      status: "PLACED",
      created_at: new Date().toISOString(),
    });

    return NextResponse.json({
      status: "ok",
      data: result,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to place order.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  if (process.env.KITE_OBSERVE_ONLY === "1" || process.env.KITE_TRADING_MODE === "options") {
    return Response.json({ error: "Manual orders disabled" }, { status: 403 });
  }
  const { searchParams } = new URL(request.url);
  let orderId = searchParams.get("order_id")?.trim();
  let variety = (searchParams.get("variety")?.trim() ?? "regular") as "regular" | "amo" | "co" | "iceberg" | "auction";

  if (!orderId) {
    try {
      const body = (await request.json()) as { order_id?: string; variety?: typeof variety };
      orderId = body.order_id?.trim();
      if (body.variety) {
        variety = body.variety;
      }
    } catch {
      // Ignore empty/non-JSON body when query params are used
    }
  }

  if (!orderId) {
    return NextResponse.json(
      {
        status: "error",
        message: "order_id is required (via ?order_id=... or JSON body).",
      },
      { status: 400 },
    );
  }

  try {
    const result = await withKiteRetry((kc) => kc.cancelOrder(variety, orderId));
    await updateLocalTradeStatus(orderId, "CANCELLED");
    return NextResponse.json({
      status: "ok",
      data: result,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to cancel order.";
    return NextResponse.json({ status: "error", message }, { status: 500 });
  }
}
