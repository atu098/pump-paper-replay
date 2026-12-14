// Pump.fun 6h paper replay bot: "prove demand first, then rent the curve".
//
// Draft notes (the reasoning baked into the numbers below):
// - A fresh pump.fun curve is mostly a lottery ticket printed by its creator,
//   so this bot never buys at birth. It waits until strangers have already
//   put real SOL in, because real reserve is the one signal that costs the
//   signaler money and therefore cannot be faked for free.
// - Two books share the five position slots. The core book takes a handful of
//   young coins with a fat real reserve, a broad buyer base, little selling,
//   and a creator who has not dumped; those get the largest ticket the
//   1%-of-reserve cap allows, up to a fixed ceiling.
// - The filler book exists only for the guardrail: at least twenty distinct
//   coins need a round trip of 0.01 SOL or more. Filler tickets sit just
//   above that line, exit within minutes, and stop once the count is safely
//   past twenty, because every extra coin is two fee legs of pure bleed.
// - Creator selling is treated as a veto, not a deduction. On this venue the
//   creator exiting early is the rug tell; no amount of other flow offsets it.
// - Buys carry tight slippage limits. Fills land two slots after the decision,
//   so a coin that has already jumped is somebody else's trade; a rejected
//   order costs only its transaction fee, a chased fill costs the whole edge.
// - Sells carry wide slippage limits and are purely mechanical: take profit,
//   stop loss, a trailing stop after a real run, a time stop, a staleness
//   stop, and an early exit when sell flow suddenly dominates recent trades.
// - Position value is marked off the bonding curve itself (constant product
//   on virtual reserves, haircut by the curve fee share), so no oracle, no
//   clock, and no randomness enter any decision; two runs agree byte for byte.
// - A global brake stops new core buys after a meaningful drawdown, and cash
//   is never fully committed, so a late core candidate can still be taken.
// - One entry per coin, ever. Re-buying a coin we already exited mostly means
//   buying back our own exit liquidity at a worse price.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_HAIRCUT = 0.9875; // protocol + creator fee share kept on a sell

// Core book: selective, cap-sized tickets, longer leash.
const CORE_MIN_RESERVE = 10; // SOL of real reserve before a coin is core-worthy
const CORE_MAX_RESERVE = 65; // past this the curve is late and completion risk rises
const CORE_MIN_BUYERS = 24;
const CORE_MAX_SELL_SHARE = 0.1;
const CORE_MAX_AGE = 2400; // slots since creation (~16 minutes)
const CORE_MAX_RATIO = 3.2; // price vs launch; refuse parabolic entries
const CORE_TICKET = 0.45; // SOL ceiling; the 1% cap usually binds first
const CORE_TAKE = 0.3;
const CORE_STOP = -0.1;
const CORE_TIME = 4500;

// Filler book: guardrail tickets, small and fast.
const FILL_MIN_RESERVE = 1.6;
const FILL_MIN_BUYERS = 7;
const FILL_MAX_SELL_SHARE = 0.25;
const FILL_MAX_AGE = 7200;
const FILL_MAX_RATIO = 3.5;
const FILL_TICKET = 0.015;
const FILL_TAKE = 0.06;
const FILL_STOP = -0.06;
const FILL_TIME = 420;
const ROUND_TRIP_GOAL = 23;
const MAX_COINS_EVER = 34;

// Shared risk rules.
const TRAIL_ARM = 0.18;
const TRAIL_GIVEBACK = 0.09;
const STALE_SLOTS = 1100;
const BUY_SLIP_BPS = 250;
const SELL_SLIP_BPS = 900;
const CASH_FLOOR = 1.2; // SOL kept uncommitted for a late core candidate
const DRAWDOWN_BRAKE = 9.15; // SOL of estimated equity; below it, no new core

interface Flow {
  bornSlot: number;
  creator: string;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  firstPrice: number;
  recentBuy: number;
  recentSell: number;
  recentStamp: number;
}

interface Held {
  kind: 'core' | 'filler';
  sinceSlot: number;
  peak: number; // best estimated PnL fraction seen
  sellSent: boolean;
}

const flow = new Map<string, Flow>();
const held = new Map<string, Held>();
const pendingKind = new Map<string, 'core' | 'filler'>();
const attempted = new Set<string>();
const buyTries = new Map<string, number>(); // rejected buys may retry, but never endlessly
const buyFilled = new Map<string, number>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function flowFor(mint: string, slot: number): Flow {
  let f = flow.get(mint);
  if (f === undefined) {
    f = {
      bornSlot: slot, creator: '', buyers: new Set<string>(), buySol: 0,
      sellSol: 0, creatorSold: false, lastTradeSlot: slot, firstPrice: 0,
      recentBuy: 0, recentSell: 0, recentStamp: slot,
    };
    flow.set(mint, f);
  }
  return f;
}

function sellShare(f: Flow): number {
  const total = f.buySol + f.sellSol;
  return total <= 0 ? 1 : f.sellSol / total;
}

// Estimated SOL a full sell would return right now, fees haircut included.
function markSol(state: any, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const tokens = Number(pos.token_amount);
  const vT = Number(curve.virtual_token_reserves);
  const vQ = Number(curve.virtual_quote_reserves) / SOL;
  if (tokens <= 0 || vT <= 0 || vQ <= 0) return 0;
  return (vQ * tokens) / (vT + tokens) * FEE_HAIRCUT;
}

function priceRatio(state: any, mint: string, f: Flow): number {
  const curve = state.curves.get(mint);
  if (!curve || f.firstPrice <= 0) return 1;
  const vT = Number(curve.virtual_token_reserves);
  const vQ = Number(curve.virtual_quote_reserves);
  if (vT <= 0) return 1;
  return (vQ / vT) / f.firstPrice;
}

function ingest(state: any, batch: any): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const f = flowFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      f.bornSlot = e.slot;
      f.creator = e.creator;
      const vT = Number(e.virtual_token_reserves);
      if (vT > 0) f.firstPrice = Number(e.virtual_quote_reserves) / vT;
    } else if (e.event === 'TradeEvent') {
      if (f.creator === '' && e.creator) f.creator = e.creator;
      if (f.firstPrice <= 0) {
        const vT = Number(e.virtual_token_reserves);
        if (vT > 0) f.firstPrice = Number(e.virtual_quote_reserves) / vT;
      }
      const sol = Number(e.quote_amount) / SOL;
      // Recent-flow window: decay by resetting once it is ~100 slots old.
      if (e.slot - f.recentStamp > 100) {
        f.recentBuy = 0;
        f.recentSell = 0;
        f.recentStamp = e.slot;
      }
      if (e.is_buy) {
        f.buyers.add(e.user);
        f.buySol += sol;
        f.recentBuy += sol;
      } else {
        f.sellSol += sol;
        f.recentSell += sol;
        if (e.user === f.creator && f.creator !== '') f.creatorSold = true;
      }
      f.lastTradeSlot = e.slot;
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
    }
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const kind = pendingKind.get(fill.mint);
      pendingKind.delete(fill.mint);
      if (fill.status === 'filled') {
        buyFilled.set(fill.mint, Number(fill.quote_lamports) / SOL);
        if (!held.has(fill.mint)) {
          held.set(fill.mint, {
            kind: kind ?? 'filler', sinceSlot: batch.slot, peak: -1, sellSent: false,
          });
        }
      } else if ((buyTries.get(fill.mint) ?? 0) < 2) {
        attempted.delete(fill.mint); // rejected/failed: retry while flow still qualifies
      }
    } else if (fill.status === 'filled') {
      const bought = buyFilled.get(fill.mint) ?? 0;
      if (bought >= 0.01) roundTripped.add(fill.mint);
      held.delete(fill.mint);
    } else {
      // A rejected or failed sell must not wedge the position: unlock it so
      // the next batch re-evaluates the exit instead of squatting on a slot.
      const h = held.get(fill.mint);
      if (h) h.sellSent = false;
    }
  }
  return touched;
}

function exitOrders(state: any, batch: any, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (h === undefined) {
      h = { kind: 'filler', sinceSlot: batch.slot, peak: -1, sellSent: false };
      held.set(mint, h);
    }
    if (h.sellSent) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const pnl = markSol(state, mint) / cost - 1;
    if (pnl > h.peak) h.peak = pnl;
    const f = flow.get(mint);
    const age = batch.slot - h.sinceSlot;
    const take = h.kind === 'core' ? CORE_TAKE : FILL_TAKE;
    const stop = h.kind === 'core' ? CORE_STOP : FILL_STOP;
    const timeStop = h.kind === 'core' ? CORE_TIME : FILL_TIME;
    const recentTotal = f ? f.recentBuy + f.recentSell : 0;
    const sellPressure = recentTotal > 0.4 && f !== undefined && f.recentSell / recentTotal > 0.65;
    const stale = f !== undefined && batch.slot - f.lastTradeSlot > STALE_SLOTS;
    const trailing = h.peak >= TRAIL_ARM && pnl <= h.peak - TRAIL_GIVEBACK;
    if (pnl >= take || pnl <= stop || trailing || age >= timeStop || stale || sellPressure) {
      h.sellSent = true;
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS,
      });
    }
  }
}

function equitySol(state: any): number {
  let total = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) total += markSol(state, mint);
  return total;
}

function entryOrders(state: any, batch: any, touched: string[], orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0) return;
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;
  const brakeOn = equitySol(state) < DRAWDOWN_BRAKE;
  const needFiller = roundTripped.size + held.size + pendingKind.size < ROUND_TRIP_GOAL;

  // Rank this slot's traded coins by real reserve, fattest first: when slots
  // are scarce the deepest curve is the one worth renting.
  const ranked = touched
    .filter((mint) => !attempted.has(mint) && !state.positions.has(mint))
    .map((mint) => {
      const curve = state.curves.get(mint);
      return { mint, reserve: curve ? Number(curve.real_quote_reserves) / SOL : 0 };
    })
    .sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));

  for (const { mint, reserve } of ranked) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    if (attempted.size >= MAX_COINS_EVER) break;
    const f = flow.get(mint);
    const curve = state.curves.get(mint);
    if (!f || !curve || curve.complete || f.creatorSold) continue;
    const age = batch.slot - f.bornSlot;
    const share = sellShare(f);
    const ratio = priceRatio(state, mint, f);
    const cap = Number(state.maxBuyLamports(mint)) / SOL;

    const coreOk = !brakeOn && reserve >= CORE_MIN_RESERVE && reserve <= CORE_MAX_RESERVE
      && f.buyers.size >= CORE_MIN_BUYERS && share <= CORE_MAX_SELL_SHARE
      && age <= CORE_MAX_AGE && ratio <= CORE_MAX_RATIO && cap >= 0.05;
    const fillOk = needFiller && reserve >= FILL_MIN_RESERVE
      && f.buyers.size >= FILL_MIN_BUYERS && share <= FILL_MAX_SELL_SHARE
      && age <= FILL_MAX_AGE && ratio <= FILL_MAX_RATIO && cap >= FILL_TICKET;
    if (!coreOk && !fillOk) continue;

    const kind = coreOk ? 'core' : 'filler';
    const ticket = coreOk ? Math.min(cap, CORE_TICKET) : FILL_TICKET;
    if (free - ticket - tx < (kind === 'core' ? 0 : CASH_FLOOR)) continue;
    attempted.add(mint);
    buyTries.set(mint, (buyTries.get(mint) ?? 0) + 1);
    pendingKind.set(mint, kind);
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(ticket * SOL)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= ticket + tx;
    slotsFree -= 1;
  }
}

await runBot({
  onBatch(state: any, batch: any) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingest(state, batch);
    const orders: OrderInput[] = [];
    exitOrders(state, batch, orders);
    entryOrders(state, batch, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
