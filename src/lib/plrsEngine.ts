import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data");
const PLRS_STATE_FILE = path.join(DATA_DIR, "plrs-state.json");

const COMPOUNDING_RATE = 0.14;
const MAX_CONSECUTIVE_LOSSES = 5;
const SHOCK_ABSORBER_ROUNDS = 4;
const SHOCK_ABSORBER_TRADES = 40;

export type LaneAllocationEntry = {
  laneAmount: number;
  totalDeployed: number;
};

export type ShockAbsorberSchedule = {
  bonusPerTrade: number;
  startRound: number;
  endRound: number;
  triggeredAtTrade: number;
};

export type PlrsState = {
  lanes: Record<string, LaneAllocationEntry[]>;
  laneOverrides?: Record<string, number>;
  shockAbsorbers: ShockAbsorberSchedule[];
};

export async function readPlrsState(): Promise<PlrsState> {
  try {
    const raw = await readFile(PLRS_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<PlrsState>;
    return {
      lanes: parsed.lanes && typeof parsed.lanes === "object" ? parsed.lanes : {},
      laneOverrides:
        parsed.laneOverrides && typeof parsed.laneOverrides === "object" ? parsed.laneOverrides : {},
      shockAbsorbers: Array.isArray(parsed.shockAbsorbers) ? parsed.shockAbsorbers : [],
    };
  } catch {
    return { lanes: {}, laneOverrides: {}, shockAbsorbers: [] };
  }
}

async function writePlrsState(state: PlrsState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${PLRS_STATE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempFile, JSON.stringify(state, null, 2), "utf8");
    await rename(tempFile, PLRS_STATE_FILE);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function getPlrsAllocation(
  tradeNumber: number,
  baseCapital: number,
): Promise<{
  finalAllocation: number;
  laneAmount: number;
  activeBonus: number;
  roundNumber: number;
  laneIndex: number;
}> {
  const state = await readPlrsState();
  const roundNumber = Math.ceil(tradeNumber / 10);
  const laneIndex = (tradeNumber - 1) % 10;
  const priorAllocations = state.lanes[String(laneIndex)] ?? [];

  let laneAmount = state.laneOverrides?.[String(laneIndex)] ?? baseCapital;
  if (priorAllocations.length > 0) {
    const last = priorAllocations[priorAllocations.length - 1];
    const sumPrevDeployed = priorAllocations.reduce((s, v) => s + v.totalDeployed, 0);
    laneAmount = +(last.laneAmount + COMPOUNDING_RATE * sumPrevDeployed).toFixed(2);
  }

  const activeBonus = +state.shockAbsorbers
    .filter((s) => roundNumber >= s.startRound && roundNumber <= s.endRound)
    .reduce((sum, s) => sum + s.bonusPerTrade, 0)
    .toFixed(2);

  return {
    finalAllocation: +(laneAmount + activeBonus).toFixed(2),
    laneAmount,
    activeBonus,
    roundNumber,
    laneIndex,
  };
}

export async function recordPlrsTradeOutcome(params: {
  tradeNumber: number;
  laneAmount: number;
  totalDeployed: number;
  pnl: number;
  baseCapital: number;
  exitReason?: "SL" | "TP" | "MAX_HOLDING" | "EOD_SQUAREOFF";
}): Promise<void> {
  const { tradeNumber, laneAmount, totalDeployed, pnl, baseCapital, exitReason } = params;
  const state = await readPlrsState();
  const roundNumber = Math.ceil(tradeNumber / 10);
  const laneKey = String((tradeNumber - 1) % 10);

  if (exitReason === "EOD_SQUAREOFF") {
    state.laneOverrides = state.laneOverrides ?? {};
    state.laneOverrides[laneKey] = totalDeployed;
    await writePlrsState(state);
    return;
  }

  if (state.laneOverrides) {
    delete state.laneOverrides[laneKey];
  }

  if (pnl > 0) {
    state.lanes[laneKey] = [];
    await writePlrsState(state);
    return;
  }

  const prior = [...(state.lanes[laneKey] ?? []), { laneAmount, totalDeployed }];

  if (prior.length >= MAX_CONSECUTIVE_LOSSES) {
    const sumPrevDeployed = prior.reduce((s, v) => s + v.totalDeployed, 0);
    const theoreticalT6 = +(laneAmount + COMPOUNDING_RATE * sumPrevDeployed).toFixed(2);
    const diffX = Math.max(0, theoreticalT6 - baseCapital);
    const bonusPerTrade = +(diffX / SHOCK_ABSORBER_TRADES).toFixed(2);

    if (bonusPerTrade > 0) {
      state.shockAbsorbers.push({
        bonusPerTrade,
        startRound: roundNumber + 1,
        endRound: roundNumber + SHOCK_ABSORBER_ROUNDS,
        triggeredAtTrade: tradeNumber,
      });
    }

    // 5th consecutive loss is settled/split and lane resets to BaseCapital
    state.lanes[laneKey] = [];
  } else {
    state.lanes[laneKey] = prior;
  }

  await writePlrsState(state);
}
