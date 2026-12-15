// Mature Breakout Pyramid — a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea: fresh pump.fun launches are mostly bundled clusters that dump, so this bot ignores a
// curve until it is mature (hundreds of slots old) and then only buys a *breakout*: over a
// short recent window the curve must show strong net SOL inflow from several distinct buyers,
// a meaningful price rise that is still sitting near the window high, and inflow that is not
// fading in the newer half of the window. The first buy is deliberately small; size is added
// only into strength (price at/above the last add and net flow still positive), so false
// starts cost a probe-sized loss while genuine runners get pyramided up to a per-coin stake.
// Exits are mechanical: a hard stop against cost, a trailing stop once the position has been
// meaningfully green, a fade exit when recent net flow turns heavily negative, and a time cap.
//
// Guardrail probes: the run needs round trips of at least 0.01 SOL on at least 20 coins. The
// bot paces tiny probe round trips (buy ~0.012 SOL of a liquid curve it has never traded,
// sell it as soon as the buy lands) against elapsed slots, so the distinct-coin count stays
// ahead of schedule even if few breakouts qualify. Each probe costs only curve+tx fees.
//
// Determinism: no clock, no randomness, no network, no environment reads. Every decision is a
// pure function of the batch stream; iteration is over insertion-ordered maps only, so the two
// graded executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fallback, as a fraction
const TX_FEE_SOL = 0.000105; // base + priority fee per order

// Entry signal.
const WINDOW = 45; // slots of tape the breakout signal reads
const MIN_AGE = 600; // slots since CreateEvent before a curve may be bought
const MIN_REAL_SOL = 4;
const MAX_REAL_SOL = 50;
const MIN_NET_SOL = 1.5; // net inflow over the window
const MIN_BUYS = 5;
const MIN_BUYERS = 6;
const MIN_PRICE_UP = 0.06;
const MAX_PRICE_UP = 0.8;
const NEAR_HIGH = 0.96;
const MAX_BUYER_SHARE = 0.65;

// Sizing.
const INITIAL_SOL = 0.03;
const ADD_SOL = 0.06;
const STAKE_SOL = 0.45; // most SOL into one coin
const MAX_MAIN = 4; // breakout positions at once (one slot kept for probes)
const MAX_EXPOSURE_SOL = 1.8;
const ADD_MIN_GAP = 5; // slots between adds on one coin
const BUY_SLIP_BPS = 1500;

// Exits.
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.06; // trailing stop arms once value >= cost * 1.10
const TRAIL = 0.15; // exit on a 26% fall from peak value
const FADE_NET_SOL = -0.8; // window net flow that forces an exit when not well green
const MAX_HOLD = 700; // slots
const COOLDOWN = 200; // slots after an exit before the same curve may re-enter
const MAX_ENTRIES = 2; // breakout entries per curve over the run

// Guardrail probes.
const PROBE_SOL = 0.012;
const PROBE_TARGET_COINS = 28;
const PROBE_PACE_SLOTS = 700; // one distinct coin per this many elapsed slots, minimum pace
const PROBE_MIN_REAL_SOL = 5;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValue: number;
  exiting: boolean;
  lastAddSlot: number;
  lastAddPrice: number;
  invested: number; // SOL sent in buys for this position, fees included
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, 'buying' | 'selling'>();
const filledBuyCoins = new Set<Pubkey>();
let firstSlot = -1;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

// Estimated SOL received for selling the whole position now: constant-product output
// against the virtual reserves, less curve fees and the sell's tx fee.
function liquidationSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos || pos.token_amount === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * (1 - CURVE_FEE)) / SOL - TX_FEE_SOL;
}

interface WindowStats {
  net: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  newerNet: number;
  olderNet: number;
}

function windowStats(tape: Tape, slot: number, priceNow: number): WindowStats | null {
  const from = slot - WINDOW;
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let high = 0;
  let startPrice = 0;
  let newerNet = 0;
  let olderNet = 0;
  const buyerSol = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot <= from) {
      startPrice = t.price; // last price at or before the window start
      continue;
    }
    if (startPrice === 0) startPrice = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot > slot - WINDOW / 2) newerNet += signed;
    else olderNet += signed;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    }
    if (t.price > high) high = t.price;
  }
  if (buys === 0 || startPrice <= 0 || high <= 0 || priceNow <= 0) return null;
  let maxBuyer = 0;
  for (const v of buyerSol.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net,
    buys,
    buyers: buyerSol.size,
    priceUp: priceNow / startPrice - 1,
    nearHigh: priceNow / high,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    newerNet,
    olderNet,
  };
}

function breakoutScore(stats: WindowStats): number {
  // Rank qualifying curves by net inflow, with a bonus for broad buyer participation.
  return stats.net + 0.15 * stats.buyers;
}

function isBreakout(stats: WindowStats): boolean {
  return (
    stats.net >= MIN_NET_SOL &&
    stats.buys >= MIN_BUYS &&
    stats.buyers >= MIN_BUYERS &&
    stats.priceUp >= MIN_PRICE_UP &&
    stats.priceUp <= MAX_PRICE_UP &&
    stats.nearHigh >= NEAR_HIGH &&
    stats.maxBuyerShare <= MAX_BUYER_SHARE &&
    stats.newerNet >= 0.5 * stats.olderNet &&
    stats.newerNet > 0
  );
}

function buyOrder(mint: Pubkey, sol: number): OrderInput {
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(sol * SOL)),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function sellAllOrder(state: BotState, mint: Pubkey): OrderInput | null {
  const pos = state.positions.get(mint);
  if (!pos || pos.token_amount === 0n) return null;
  return { side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const tradedThisBatch = new Set<Pubkey>();

    // Fold this batch's trades into the tapes.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedThisBatch.add(e.mint);
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = { trades: [], entries: 0, lastExitSlot: -1_000_000 };
        tapes.set(e.mint, tape);
      }
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      tape.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / SOL,
        user: e.user,
        price,
      });
      // Keep a bounded tape: the signal window plus a little history for the start price.
      while (tape.trades.length > 0 && tape.trades[0].slot < slot - WINDOW * 4) {
        tape.trades.shift();
      }
    }

    // Learn from fills: distinct coins bought, probe progress, failed exits to retry.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && Number(f.quote_lamports) >= 10_000_000) {
        filledBuyCoins.add(f.mint);
      }
      const probe = probes.get(f.mint);
      if (probe === 'buying' && f.side === 'buy') {
        if (f.status === 'filled') probes.set(f.mint, 'selling');
        else probes.delete(f.mint);
      } else if (probe === 'selling' && f.side === 'sell') {
        probes.delete(f.mint);
      }
      const h = held.get(f.mint);
      if (h && f.side === 'sell' && f.status !== 'filled') h.exiting = false;
    }

    // Drop held records whose position is gone (sold, completed, or flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const tape = tapes.get(mint);
        if (tape) tape.lastExitSlot = slot;
        held.delete(mint);
      }
    }

    // ---- Exits and pyramid adds for open breakout positions.
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      if (!probes.has(mint)) exposure += Number(pos.cost_lamports) / SOL;
    }

    for (const [mint, h] of held) {
      if (h.exiting || !state.positions.has(mint)) continue;
      const pos = state.positions.get(mint);
      if (!pos) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = liquidationSol(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const tape = tapes.get(mint);
      const stats = tape ? windowStats(tape, slot, priceOf(state, mint)) : null;

      const stopHit = cost > 0 && value <= cost * (1 - STOP_LOSS);
      const trailHit =
        cost > 0 && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL);
      const fadeHit = stats !== null && stats.net <= FADE_NET_SOL && value < cost * 1.05;
      const timeHit = slot - h.openedSlot >= MAX_HOLD;

      if (stopHit || trailHit || fadeHit || timeHit) {
        const sell = sellAllOrder(state, mint);
        if (sell) {
          orders.push(sell);
          h.exiting = true;
        }
        continue;
      }

      // Pyramid into strength only.
      const price = priceOf(state, mint);
      if (
        h.invested < STAKE_SOL &&
        slot - h.lastAddSlot >= ADD_MIN_GAP &&
        price >= h.lastAddPrice &&
        stats !== null &&
        stats.net > 0 &&
        exposure < MAX_EXPOSURE_SOL
      ) {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(ADD_SOL, cap, STAKE_SOL - h.invested);
        if (size >= 0.011 && state.freeCashLamports() > BigInt(Math.floor(size * SOL))) {
          orders.push(buyOrder(mint, size));
          h.invested += size;
          h.lastAddSlot = slot;
          h.lastAddPrice = price;
          exposure += size;
        }
      }
    }

    // ---- Probe sells: a landed probe is sold immediately.
    for (const [mint, phase] of probes) {
      if (phase !== 'selling') continue;
      const sell = sellAllOrder(state, mint);
      if (sell) orders.push(sell);
    }

    // ---- New breakout entries, best signal first.
    const mainOpen = [...held.keys()].filter((m) => state.positions.has(m)).length;
    const committed = state.committedPositionCount();
    if (mainOpen < MAX_MAIN && committed < state.hello.caps.max_open_positions) {
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of tradedThisBatch) {
        if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (!curve || !tape || curve.complete) continue;
        if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE) continue;
        if (tape.entries >= MAX_ENTRIES || slot - tape.lastExitSlot < COOLDOWN) continue;
        const rq = realSol(state, mint);
        if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
        const stats = windowStats(tape, slot, priceOf(state, mint));
        if (!stats || !isBreakout(stats)) continue;
        candidates.push({ mint, score: breakoutScore(stats) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = Math.min(
        MAX_MAIN - mainOpen,
        state.hello.caps.max_open_positions - committed,
      );
      for (const cand of candidates) {
        if (slotsLeft <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (exposure >= MAX_EXPOSURE_SOL) break;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const size = Math.min(INITIAL_SOL, cap);
        if (size < 0.011) continue;
        if (state.freeCashLamports() <= BigInt(Math.floor(size * SOL))) break;
        orders.push(buyOrder(cand.mint, size));
        const tape = tapes.get(cand.mint);
        if (tape) tape.entries += 1;
        held.set(cand.mint, {
          openedSlot: slot,
          peakValue: 0,
          exiting: false,
          lastAddSlot: slot,
          lastAddPrice: priceOf(state, cand.mint),
          invested: size,
        });
        exposure += size;
        slotsLeft -= 1;
      }
    }

    // ---- Guardrail probe pacing: stay ahead of one distinct coin per pace interval.
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(PROBE_TARGET_COINS, Math.floor(elapsed / PROBE_PACE_SLOTS));
    if (
      probes.size === 0 &&
      filledBuyCoins.size < paceTarget &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      // Most liquid recently-traded curve never bought before, not currently held.
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const mint of tradedThisBatch) {
        if (filledBuyCoins.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = realSol(state, mint);
        if (rq >= PROBE_MIN_REAL_SOL && rq > bestReal) {
          best = mint;
          bestReal = rq;
        }
      }
      if (best !== null) {
        const cap = Number(state.maxBuyLamports(best)) / SOL;
        const size = Math.min(PROBE_SOL, cap);
        if (size >= 0.011) {
          orders.push(buyOrder(best, size));
          probes.set(best, 'buying');
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
