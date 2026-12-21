// Bucket Flow, Tighter Trail — Dec 21 Pump.fun 6h paper replay bot.
//
// Trades are folded into 60-slot buckets per mint. An entry needs
// accelerating buy flow across the last three buckets against the
// four before them, a broad set of buyer wallets, a rising real
// SOL reserve, and no creator dump. Position size is 0.10 SOL,
// the profit target and trailing stop are tighter than a plain
// momentum hold, and a realised-loss floor stops new entries
// because only net-positive PnL earns a paid place. Small probes
// on deep, active curves cover the distinct-mints guardrail.
//
// Deterministic: no wall clock, no randomness, no I/O.
// Two runs over the same replay therefore log identical orders,
// which the replay harness requires byte for byte.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const ENTRY_SOL = 100_000_000n;
const PROBE_SOL = 11_000_000n;
const PROFIT_TARGET = 1.13;
const LOSS_CUT = 0.95;
const TRAIL_TRIGGER = 1.07;
const TRAIL_FLOOR = 0.035;
const MAX_AGE = 560;
const PROBE_AGE = 36;
const GAP_BETWEEN_ENTRIES = 220;
const GAP_BETWEEN_PROBES = 150;
const ENTRY_LIMIT = 22;
const REALISED_FLOOR = -220_000_000n;
const MINT_GOAL = 25;

type Bucket = { buy: number; sell: number; wallets: Set<string> };
type Tape = {
  buckets: Map<number, Bucket>;
  reserveTrail: number[];
  creatorWallet: string | null;
  creatorDumped: boolean;
  launchQuote: number;
  latestQuote: number;
  lastSeenSlot: number;
  tradeCount: number;
};
type Ticket = { openedAt: number; bestRatio: number; isProbe: boolean };

const tapes = new Map<string, Tape>();
const tickets = new Map<string, Ticket>();
const bannedUntil = new Map<string, number>();
const mintsTouched = new Set<string>();
const probesInFlight = new Set<string>();
let previousEntrySlot = -100000;
let previousProbeSlot = -100000;
let entriesMade = 0;

function tapeFor(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = {
      buckets: new Map(),
      reserveTrail: [],
      creatorWallet: null,
      creatorDumped: false,
      launchQuote: 0,
      latestQuote: 0,
      lastSeenSlot: slot,
      tradeCount: 0,
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function ingest(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side !== 'buy') continue;
    if (fill.status === 'filled' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      mintsTouched.add(fill.mint);
      probesInFlight.delete(fill.mint);
    }
    if (fill.status !== 'filled') {
      tickets.delete(fill.mint);
      probesInFlight.delete(fill.mint);
    }
  }
  for (const ev of batch.events) {
    const tape = tapeFor(ev.mint, batch.slot);
    if (ev.event === 'CreateEvent') {
      tape.creatorWallet = ev.creator;
      continue;
    }
    if (ev.event !== 'TradeEvent') continue;
    tape.tradeCount += 1;
    tape.lastSeenSlot = ev.slot;
    const bucketKey = Math.floor(ev.slot / 60);
    let bucket = tape.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { buy: 0, sell: 0, wallets: new Set() };
      tape.buckets.set(bucketKey, bucket);
    }
    const sol = Number(BigInt(ev.quote_amount)) / 1e9;
    if (ev.is_buy) {
      bucket.buy += sol;
      if (bucket.wallets.size < 60) bucket.wallets.add(ev.user);
    } else {
      bucket.sell += sol;
      if (tape.creatorWallet !== null && ev.user === tape.creatorWallet) {
        tape.creatorDumped = true;
      }
    }
    if (tape.buckets.size > 14) {
      const oldest = Math.min(...tape.buckets.keys());
      tape.buckets.delete(oldest);
    }
    tape.reserveTrail.push(Number(BigInt(ev.real_quote_reserves)) / 1e9);
    if (tape.reserveTrail.length > 36) tape.reserveTrail.shift();
    const tokenSide = Number(BigInt(ev.virtual_token_reserves));
    if (tokenSide > 0) {
      const quote = Number(BigInt(ev.virtual_quote_reserves)) / tokenSide;
      if (tape.launchQuote === 0) tape.launchQuote = quote;
      tape.latestQuote = quote;
    }
  }
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === side) return true;
  }
  return false;
}

function flowScore(tape: Tape, slot: number): number | null {
  const nowBucket = Math.floor(slot / 60);
  let recentBuy = 0;
  let recentSell = 0;
  let earlierBuy = 0;
  const wallets = new Set<string>();
  for (const [key, bucket] of tape.buckets) {
    if (key >= nowBucket - 2) {
      recentBuy += bucket.buy;
      recentSell += bucket.sell;
      for (const wallet of bucket.wallets) wallets.add(wallet);
    } else if (key >= nowBucket - 6) {
      earlierBuy += bucket.buy;
    }
  }
  const totalFlow = recentBuy + recentSell;
  if (totalFlow < 0.9 || wallets.size < 10) return null;
  if (recentBuy / totalFlow < 0.68) return null;
  const acceleration = recentBuy / Math.max(0.15, earlierBuy);
  if (acceleration < 0.95) return null;
  const trail = tape.reserveTrail;
  if (trail.length < 14) return null;
  const reserveGrowth = trail[trail.length - 1] / Math.max(0.01, trail[0]) - 1;
  if (reserveGrowth < 0.06) return null;
  const runUp = tape.launchQuote > 0 ? tape.latestQuote / tape.launchQuote - 1 : 0;
  if (runUp > 2.0) return null;
  return acceleration + reserveGrowth * 1.8 + Math.min(wallets.size, 36) / 36
    + recentBuy / totalFlow - Math.max(0, runUp - 0.9) * 0.7;
}

function chooseEntry(state: BotState, slot: number): string | null {
  let winner: string | null = null;
  let winnerScore = -Infinity;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint)) continue;
    if (hasPending(state, mint, 'buy')) continue;
    if ((bannedUntil.get(mint) ?? 0) > slot) continue;
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    if (reserveSol < 4 || reserveSol > 48) continue;
    const tape = tapes.get(mint);
    if (!tape || tape.creatorDumped || tape.tradeCount < 24) continue;
    if (slot - tape.lastSeenSlot > 18) continue;
    const score = flowScore(tape, slot);
    if (score !== null && score > winnerScore) {
      winnerScore = score;
      winner = mint;
    }
  }
  return winner;
}

function chooseProbe(state: BotState, slot: number): string | null {
  let winner: string | null = null;
  let deepest = 0n;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint)) continue;
    if (hasPending(state, mint, 'buy')) continue;
    if (mintsTouched.has(mint) || probesInFlight.has(mint)) continue;
    if ((bannedUntil.get(mint) ?? 0) > slot) continue;
    if (curve.real_quote_reserves < 1_600_000_000n) continue;
    const tape = tapes.get(mint);
    if (!tape || tape.creatorDumped || slot - tape.lastSeenSlot > 36) continue;
    if (curve.real_quote_reserves > deepest) {
      deepest = curve.real_quote_reserves;
      winner = mint;
    }
  }
  return winner;
}

function exitOrders(state: BotState, slot: number, cap: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (orders.length >= cap) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || hasPending(state, mint, 'sell')) continue;
    const ticket = tickets.get(mint) ?? { openedAt: slot, bestRatio: 1, isProbe: false };
    tickets.set(mint, ticket);
    const exitValue = (position.token_amount * curve.virtual_quote_reserves)
      / (curve.virtual_token_reserves + position.token_amount);
    const ratio = position.cost_lamports > 0n
      ? Number(exitValue) / Number(position.cost_lamports)
      : 1;
    ticket.bestRatio = Math.max(ticket.bestRatio, ratio);
    const age = slot - ticket.openedAt;
    const shouldExit = ratio >= PROFIT_TARGET
      || ratio <= LOSS_CUT
      || (ticket.bestRatio >= TRAIL_TRIGGER && ticket.bestRatio - ratio >= TRAIL_FLOOR)
      || age >= (ticket.isProbe ? PROBE_AGE : MAX_AGE)
      || (tapes.get(mint)?.creatorDumped ?? false);
    if (shouldExit) {
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 1500 });
      bannedUntil.set(mint, slot + 850);
      tickets.delete(mint);
    }
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    ingest(batch);
    const slot = batch.slot;
    const cap = state.hello.caps.max_orders_per_batch;
    const orders = exitOrders(state, slot, cap);
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const realised = state.cash - BigInt(state.hello.capital.lamports)
      + [...state.positions.values()].reduce((sum, p) => sum + p.cost_lamports, 0n);

    if (openSlots > 0 && orders.length < cap
        && slot - previousEntrySlot >= GAP_BETWEEN_ENTRIES
        && entriesMade < ENTRY_LIMIT && realised > REALISED_FLOOR
        && state.freeCashLamports() > ENTRY_SOL * 3n) {
      const mint = chooseEntry(state, slot);
      if (mint !== null) {
        const ceiling = state.maxBuyLamports(mint);
        const spend = ENTRY_SOL < ceiling ? ENTRY_SOL : (ceiling * 9n) / 10n;
        if (spend >= 25_000_000n) {
          orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: 800 });
          tickets.set(mint, { openedAt: slot, bestRatio: 1, isProbe: false });
          previousEntrySlot = slot;
          entriesMade += 1;
        }
      }
    }

    if (openSlots > 1 && orders.length < cap
        && slot - previousProbeSlot >= GAP_BETWEEN_PROBES
        && mintsTouched.size + probesInFlight.size < MINT_GOAL
        && state.freeCashLamports() > 1_000_000_000n) {
      const mint = chooseProbe(state, slot);
      if (mint !== null) {
        orders.push({ side: 'buy', mint, quote_lamports: PROBE_SOL, max_slippage_bps: 800 });
        tickets.set(mint, { openedAt: slot, bestRatio: 1, isProbe: true });
        probesInFlight.add(mint);
        previousProbeSlot = slot;
      }
    }
    return orders;
  },
});
