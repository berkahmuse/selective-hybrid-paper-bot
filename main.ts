// Selective hybrid paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Capital preservation first: most of the 10 SOL stays in cash. Two jobs only.
//  1) Minbar probes: tiny 0.012 SOL round trips on liquid, calm curves, sold as
//     soon as the buy lands, until 24 distinct coins are done (bar is 20).
//  2) Main trades, only on a strong edge, max 3 open, ~0.85 SOL total exposure:
//     A) momentum continuation: heavy net inflow, many distinct buyers, price
//        rising but not parabolic, sitting near its window high;
//     B) dip reversion on a strong curve: deep pullback from a recent high
//        while buyers step back in and net flow has already turned positive.
// Exits: take profit, trailing stop once armed, hard stop, flow reversal,
// a whale sell, or a time limit. A realised-loss guard stops new main trades.
// Deterministic: no clock, no randomness; every decision is a pure function of
// the hello / batch / orders / slot stream the harness sends.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const PROBE_LAMPORTS = 12_000_000n; // 0.012 SOL, safely over the 0.01 round-trip bar
const PROBE_TARGET = 24;
const MAX_MAIN_OPEN = 2;
const MAX_EXPOSURE = 0.38 * SOL;
const LOSS_GUARD = -0.22 * SOL;

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual token
  real: number; // real SOL reserve, lamports
  buy: boolean;
  sol: number; // lamports
  user: string;
}

interface Book {
  ticks: Tick[];
  firstSlot: number;
  creator: string;
  creatorSold: boolean;
  lastSlot: number;
}

interface Pos {
  kind: 'probe' | 'main';
  entrySlot: number;
  peakValue: number; // best liquidation value seen, lamports
  committed: number; // lamports sent in buys for this position
  target: number; // lamports we aim to hold in total (main only)
  adds: number;
}

const books = new Map<Pubkey, Book>();
const positions = new Map<Pubkey, Pos>();
const probeDone = new Set<Pubkey>();
const probeTried = new Set<Pubkey>();
const mainDone = new Set<Pubkey>();
const cooldownUntil = new Map<Pubkey, number>();
let firstSlot = -1;
let startCash = 0;

function book(mint: Pubkey, slot: number): Book {
  let b = books.get(mint);
  if (!b) {
    b = { ticks: [], firstSlot: slot, creator: '', creatorSold: false, lastSlot: slot };
    books.set(mint, b);
  }
  return b;
}

/** Approx SOL received for selling all held tokens now, curve fees deducted. */
function liquidation(state: BotState, mint: Pubkey): number {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!held || !curve || curve.virtual_token_reserves === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(held.token_amount);
  if (!(vt > 0) || !(vq > 0) || !(t > 0)) return 0;
  const gross = vq - (vt * vq) / (vt + t);
  return gross * 0.9875;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  maxBuyer: number;
  maxSell: number;
  firstPrice: number;
  high: number;
  low: number;
  lastBuy: boolean;
}

function flow(b: Book, sinceSlot: number): Flow {
  const f: Flow = {
    net: 0, buySol: 0, sellSol: 0, buys: 0, sells: 0,
    buyers: new Set(), maxBuyer: 0, maxSell: 0,
    firstPrice: 0, high: 0, low: Infinity, lastBuy: false,
  };
  const byBuyer = new Map<string, number>();
  for (const t of b.ticks) {
    if (t.slot < sinceSlot) continue;
    if (f.firstPrice === 0) f.firstPrice = t.price;
    if (t.price > f.high) f.high = t.price;
    if (t.price < f.low) f.low = t.price;
    f.lastBuy = t.buy;
    if (t.buy) {
      f.net += t.sol; f.buySol += t.sol; f.buys++;
      f.buyers.add(t.user);
      const s = (byBuyer.get(t.user) ?? 0) + t.sol;
      byBuyer.set(t.user, s);
      if (s > f.maxBuyer) f.maxBuyer = s;
    } else {
      f.net -= t.sol; f.sellSol += t.sol; f.sells++;
      if (t.sol > f.maxSell) f.maxSell = t.sol;
    }
  }
  return f;
}

function priceNow(b: Book): number {
  return b.ticks.length ? b.ticks[b.ticks.length - 1].price : 0;
}

/** Score a main-trade candidate; 0 = no trade. Higher is stronger. */
function mainSignal(state: BotState, mint: Pubkey, slot: number): { score: number; target: number } {
  const b = books.get(mint);
  const curve = state.curves.get(mint);
  if (!b || !curve || curve.complete || b.creatorSold) return { score: 0, target: 0 };
  const real = Number(curve.real_quote_reserves);
  if (real < 18 * SOL || real > 68 * SOL) return { score: 0, target: 0 };
  if (slot - b.firstSlot < 25) return { score: 0, target: 0 };
  const p = priceNow(b);
  if (!(p > 0)) return { score: 0, target: 0 };

  // A) Momentum continuation over ~120 slots.
  const a = flow(b, slot - 120);
  if (
    a.net >= 4.2 * SOL && a.buys >= 10 && a.buyers.size >= 8 &&
    a.buySol > 0 && a.sellSol <= 0.25 * a.buySol &&
    a.maxBuyer <= 0.30 * a.buySol && a.maxSell < 1.2 * SOL &&
    a.firstPrice > 0 && p >= a.firstPrice * 1.06 && p <= a.firstPrice * 1.26 &&
    a.high > 0 && p >= a.high * 0.965
  ) {
    const recent = flow(b, slot - 35);
    if (recent.net >= 1.1 * SOL && recent.lastBuy) {
      return { score: 100 + a.net / SOL + a.buyers.size, target: 0.18 * SOL };
    }
  }

  // B) Dip reversion: strong curve, deep pullback, flow already turned.
  if (real >= 26 * SOL) {
    const wide = flow(b, slot - 1500);
    if (wide.high > 0) {
      const dd = 1 - p / wide.high;
      const recent = flow(b, slot - 45);
      const last8 = b.ticks.slice(-8);
      const lastBuys = last8.filter((t) => t.buy).length;
      if (
        dd >= 0.25 && dd <= 0.38 &&
        recent.net >= 0.6 * SOL && recent.buys >= 5 && recent.lastBuy &&
        lastBuys >= 6 && recent.maxSell < 0.9 * SOL &&
        wide.low > 0 && wide.low < Infinity && p >= wide.low * 1.015
      ) {
        return { score: 80 + dd * 40 + recent.net / SOL, target: 0.16 * SOL };
      }
    }
  }
  return { score: 0, target: 0 };
}

/** A calm, liquid curve is good enough for a minbar probe. */
function probeOk(state: BotState, mint: Pubkey, slot: number): boolean {
  const b = books.get(mint);
  const curve = state.curves.get(mint);
  if (!b || !curve || curve.complete) return false;
  const real = Number(curve.real_quote_reserves);
  if (real < 6 * SOL || real > 75 * SOL) return false;
  if (slot - b.firstSlot < 20 || slot - b.lastSlot > 12) return false;
  const f = flow(b, slot - 60);
  if (f.buys + f.sells < 4) return false;
  if (f.net < -0.6 * SOL || f.maxSell >= 1.5 * SOL) return false;
  if (f.firstPrice > 0 && priceNow(b) < f.firstPrice * 0.94) return false;
  return true;
}

await runBot({
  onHello(state) {
    startCash = Number(state.hello.capital.lamports);
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills: close out bookkeeping for finished positions.
    for (const f of batch.fills) {
      const pos = positions.get(f.mint);
      if (f.side === 'sell' && f.status === 'filled' && pos) {
        if (pos.kind === 'probe') probeDone.add(f.mint);
        else { mainDone.add(f.mint); cooldownUntil.set(f.mint, slot + 4000); }
        positions.delete(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled' && pos && !state.positions.has(f.mint)) {
        // Buy never landed: free the slot so another coin can be tried.
        if (pos.kind === 'probe') probeTried.delete(f.mint);
        positions.delete(f.mint);
      }
    }

    // Fold events into tapes.
    for (const e of batch.events) {
      const b = book(e.mint, e.slot);
      b.lastSlot = e.slot;
      if (e.event === 'CreateEvent') {
        b.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        if (vt > 0 && vq > 0) {
          b.ticks.push({
            slot: e.slot, price: vq / vt,
            real: Number(e.real_quote_reserves),
            buy: e.is_buy, sol: Number(e.quote_amount), user: e.user,
          });
        }
        if (!e.is_buy && b.creator && e.user === b.creator) b.creatorSold = true;
        while (b.ticks.length && b.ticks[0].slot < slot - 2200) b.ticks.shift();
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let free = Number(state.freeCashLamports());
    const tx = Number(state.txFeeLamports());
    let committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;

    // ---- Exits first: probes sell at once; mains follow their rules. ----
    for (const [mint, pos] of [...positions]) {
      if (orders.length >= maxOrders) break;
      const held = state.positions.get(mint);
      if (!held || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (pos.kind === 'probe') {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
        free -= tx;
        continue;
      }
      const value = liquidation(state, mint);
      const cost = Number(held.cost_lamports);
      if (value > pos.peakValue) pos.peakValue = value;
      const b = books.get(mint);
      const heldSlots = slot - pos.entrySlot;
      const recent = b ? flow(b, slot - 60) : null;
      const exit =
        (cost > 0 && value >= cost * 1.14) || // take profit
        (cost > 0 && value <= cost * 0.93) || // hard stop
        (cost > 0 && pos.peakValue >= cost * 1.08 && value <= pos.peakValue * 0.945) || // trail
        (recent !== null && recent.net <= -2.2 * SOL) || // flow reversal
        (recent !== null && recent.maxSell >= 2.4 * SOL) || // whale sell
        (b !== undefined && b.creatorSold) ||
        heldSlots >= 650; // time limit
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
        free -= tx;
      }
    }

    // Equity estimate for the loss guard (cash + liquidation of mains).
    let equity = Number(state.cash);
    let exposure = 0;
    let mainOpen = 0;
    let probeOpen = 0;
    for (const [mint, pos] of positions) {
      const held = state.positions.get(mint);
      if (pos.kind === 'main') {
        mainOpen++;
        exposure += held ? Number(held.cost_lamports) : pos.committed;
        equity += liquidation(state, mint);
      } else probeOpen++;
    }
    const lossGuardHit = startCash > 0 && equity - startCash <= LOSS_GUARD;

    // ---- Main entries / adds: only a strong signal, sized by the cap. ----
    if (!lossGuardHit && orders.length < maxOrders) {
      const cands: { mint: Pubkey; score: number; target: number }[] = [];
      for (const mint of books.keys()) {
        if (positions.has(mint) || pendingMints.has(mint) || mainDone.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const s = mainSignal(state, mint, slot);
        if (s.score > 0) cands.push({ mint, score: s.score, target: s.target });
      }
      cands.sort((x, y) => y.score - x.score || (x.mint < y.mint ? -1 : 1));
      for (const c of cands) {
        if (orders.length >= maxOrders || mainOpen >= MAX_MAIN_OPEN || committed >= maxOpen) break;
        const cap = Number(state.maxBuyLamports(c.mint));
        const amount = Math.min(c.target, cap, MAX_EXPOSURE - exposure);
        if (amount < 0.06 * SOL || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 600 });
        positions.set(c.mint, { kind: 'main', entrySlot: slot, peakValue: 0, committed: amount, target: c.target, adds: 0 });
        free -= amount + tx; exposure += amount; mainOpen++; committed++;
        pendingMints.add(c.mint);
      }
      // One add per held main that is winning and still signalling.
      for (const [mint, pos] of positions) {
        if (orders.length >= maxOrders) break;
        if (pos.kind !== 'main' || pos.adds >= 2 || pendingMints.has(mint)) continue;
        const held = state.positions.get(mint);
        if (!held) continue;
        const cost = Number(held.cost_lamports);
        if (pos.committed >= pos.target || liquidation(state, mint) < cost * 1.04) continue;
        if (mainSignal(state, mint, slot).score === 0) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(pos.target - pos.committed, cap, MAX_EXPOSURE - exposure);
        if (amount < 0.05 * SOL || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 600 });
        pos.committed += amount; pos.adds++;
        free -= amount + tx; exposure += amount;
        pendingMints.add(mint);
      }
    }

    // ---- Minbar probes: fill remaining slots until the bar is safe. ----
    if (probeDone.size + probeOpen < PROBE_TARGET && orders.length < maxOrders) {
      for (const mint of books.keys()) {
        if (orders.length >= maxOrders || committed >= maxOpen) break;
        if (probeDone.size + probeOpen >= PROBE_TARGET) break;
        if (positions.has(mint) || pendingMints.has(mint) || probeDone.has(mint) || probeTried.has(mint)) continue;
        if (!probeOk(state, mint, slot)) continue;
        const cap = Number(state.maxBuyLamports(mint));
        if (cap < Number(PROBE_LAMPORTS) || free < Number(PROBE_LAMPORTS) + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: 500 });
        positions.set(mint, { kind: 'probe', entrySlot: slot, peakValue: 0, committed: Number(PROBE_LAMPORTS), target: 0, adds: 0 });
        probeTried.add(mint);
        free -= Number(PROBE_LAMPORTS) + tx; probeOpen++; committed++;
        pendingMints.add(mint);
        if (probeOpen >= 2) break;
      }
    }

    // Prune dead tapes so memory stays flat on a long window.
    if (slot % 500 === 0) {
      for (const [mint, b] of books) {
        if (!positions.has(mint) && slot - b.lastSlot > 4000) books.delete(mint);
      }
    }
    return orders;
  },
});
