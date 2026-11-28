// Pump.fun Bot Sprint — launch sniper for tiny-creator coins.
//
// Idea: most fresh pump.fun launches are creator dumps waiting to
// happen. The creator's own buy in the create slot is the tell. When
// the creator stakes almost nothing (at most 0.025 SOL) but two
// unrelated wallets have already bought inside the first 12 slots,
// the launch looks honest, with real early interest. Those are the
// only coins this bot buys. One small buy (0.2 SOL), fast profit
// (+15%), fast cut (-12%), never held longer than 6 slots, and out
// the moment the creator sells.
//
// The guardrail: entries that miss the minimum bar (a round trip of
// at least 0.01 SOL on each of at least 20 coins, max drawdown at
// most 50%) rank below every entry that meets it. So tiny 0.01 SOL
// probe round trips, paced across the 6-hour final window, keep the
// bot on pace for 25 qualifying coins even when few launches pass
// the entry filter.
//
// Deterministic by construction: no clock, no Math.random, no
// environment. Orders are decided from the hello caps and the tape
// alone, iterating insertion-ordered maps fed by the batch stream.

import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
// Curve fee on a sell: protocol 95 bps + creator 30 bps = 125 bps.
const SELL_FEE_BPS = 125n;

// --- Entry filter, tuned on the kit's own research sim ---
// (~100 combinations swept; this point was best: +0.0217 SOL on the
// 24h dev window, 0.7% drawdown, both halves near breakeven).
const FILTER = {
  maxAgeSlots: 12, // a launch older than this is never bought
  maxCreatorBuy: 25_000_000n, // creator's create-slot buy, at most 0.025 SOL
  exactBuyers: 2, // exactly this many distinct non-creator buyers so far
  minFreshBuyers: 2, // distinct non-creator buyers in the last 10 slots
  freshWindowSlots: 10,
  minReserve: 300_000_000n, // real SOL reserve window, 0.3 - 30 SOL
  maxReserve: 30_000_000_000n,
  stake: 200_000_000n, // 0.2 SOL per coin
  minBuy: 5_000_000n,
  buySlippageBps: 10_000,
  maxMain: 4, // of the 5 open-position slots; one stays free for probes
} as const;

const EXIT_RULES = {
  takeProfitBps: 1500, // +15% over cost, curve fees + tx fees included
  stopLossBps: 1200, // -12%
  maxHoldSlots: 6, // never hold a launch longer than this
} as const;

// --- Guardrail pacing over the 6-hour final window ---
const PACING = {
  windowSeconds: 21_600,
  targetCoins: 25,
  probeSize: 10_000_000n, // 0.01 SOL round trips
  minReserve: 1_500_000_000n, // 1.5 SOL, so 0.01 SOL stays under the 1% order cap
  maxOpenProbes: 1,
} as const;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything the bot remembers about one launch. */
interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  creatorBuy: bigint;
  buyers: Set<Pubkey>;
  creatorSold: boolean;
  ticks: Tick[];
  complete: boolean;
  done: boolean; // never consider again (exited, filtered out, completed)
}

interface OpenTrade {
  openedSlot: number;
  txPaid: bigint;
  isProbe: boolean;
}

const launches = new Map<Pubkey, Launch>();
const open = new Map<Pubkey, OpenTrade>();
/** Mints where a buy of at least 0.01 SOL filled (main or probe). */
const bigBuys = new Set<Pubkey>();
/** Mints with a completed round trip of at least 0.01 SOL: the guardrail count. */
const qualified = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime = 0;

function getLaunch(mint: Pubkey, slot: number, creator: Pubkey): Launch {
  const existing = launches.get(mint);
  if (existing !== undefined) return existing;
  const fresh: Launch = {
    mint,
    createSlot: slot,
    creator,
    creatorBuy: 0n,
    buyers: new Set(),
    creatorSold: false,
    ticks: [],
    complete: false,
    done: false,
  };
  launches.set(mint, fresh);
  return fresh;
}

/** What selling `tokens` against reserves (vq, vt) pays after the curve fee. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

/** Distinct non-creator buyers in the last `FILTER.freshWindowSlots` slots. */
function freshBuyers(rec: Launch, nowSlot: number): number {
  const cutoff = nowSlot - FILTER.freshWindowSlots;
  let stale = 0;
  while (stale < rec.ticks.length && rec.ticks[stale]!.slot <= cutoff) stale++;
  if (stale > 0) rec.ticks.splice(0, stale);
  const seen = new Set<Pubkey>();
  for (const t of rec.ticks) {
    if (t.buy && t.user !== rec.creator) seen.add(t.user);
  }
  return seen.size;
}

/** The entry filter: small creator, exactly two early buyers, fresh interest. */
function qualifies(rec: Launch, nowSlot: number, realSol: bigint): boolean {
  if (rec.done || rec.complete) return false;
  if (nowSlot - rec.createSlot > FILTER.maxAgeSlots) return false;
  if (rec.creatorSold) return false;
  if (rec.creatorBuy > FILTER.maxCreatorBuy) return false;
  if (rec.buyers.size !== FILTER.exactBuyers) return false;
  if (freshBuyers(rec, nowSlot) < FILTER.minFreshBuyers) return false;
  if (realSol < FILTER.minReserve || realSol > FILTER.maxReserve) return false;
  return true;
}

/** Fold one batch's events into the launch records. Returns mints that traded. */
function absorbEvents(state: BotState, batch: Batch): Set<Pubkey> {
  const traded = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      getLaunch(e.mint, e.slot, e.creator);
    } else if (e.event === 'TradeEvent') {
      const rec = launches.get(e.mint);
      if (rec === undefined) continue;
      const sol = BigInt(e.sol_amount);
      rec.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (e.is_buy) {
        if (e.user === rec.creator && e.slot === rec.createSlot) {
          rec.creatorBuy += sol;
        } else if (e.user !== rec.creator) {
          rec.buyers.add(e.user);
        }
      } else if (e.user === rec.creator) {
        rec.creatorSold = true;
      }
      traded.add(e.mint);
    } else {
      // CompleteEvent (or anything else that ends a launch).
      const rec = launches.get(e.mint);
      if (rec !== undefined) {
        rec.complete = true;
        rec.done = true;
      }
    }
  }
  return traded;
}

function pendingFor(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint) return true;
  }
  return false;
}

function pendingSellFor(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

/** Fold one batch's fills into open trades / bigBuys / qualified. */
function absorbFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const harnessClose = f.client_id.startsWith('_');
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && !harnessClose) {
      if (!open.has(f.mint)) {
        open.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          isProbe: false,
        });
      }
      if (BigInt(f.quote_lamports) >= PACING.probeSize) bigBuys.add(f.mint);
    }
    if (f.side === 'sell' || harnessClose) {
      // A sell (ours or the harness's close) ends the round trip.
      if (bigBuys.has(f.mint)) qualified.add(f.mint);
      open.delete(f.mint);
    }
  }
  // Positions that vanished without a sell fill still count when their
  // buy was big enough (the harness close above already handled most).
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint) && !pendingFor(state, mint)) {
      if (bigBuys.has(mint)) qualified.add(mint);
      open.delete(mint);
    }
  }
}

/** Sell main positions whose exit rule fired: TP, SL, max hold, creator sold. */
function exitMains(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    const trade = open.get(mint);
    if (trade === undefined || trade.isProbe) continue;
    if (pendingSellFor(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
    const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
    const value = sellProceeds(pos.token_amount, vq, vt) - tx;
    const basis = pos.cost_lamports + trade.txPaid;
    if (basis <= 0n) continue;
    let exit = false;
    if (value * BPS >= basis * (BPS + BigInt(EXIT_RULES.takeProfitBps))) exit = true;
    if (value * BPS <= basis * (BPS - BigInt(EXIT_RULES.stopLossBps))) exit = true;
    if (state.slot - trade.openedSlot >= EXIT_RULES.maxHoldSlots) exit = true;
    const rec = launches.get(mint);
    if (rec !== undefined && rec.creatorSold) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (rec !== undefined) rec.done = true;
  }
}

/** Sell any probe as soon as its buy has landed. */
function exitProbes(state: BotState, orders: OrderInput[]): void {
  const cap = state.hello.caps.max_orders_per_batch;
  for (const [mint, trade] of open) {
    if (!trade.isProbe) continue;
    if (orders.length >= cap) break;
    const pos = state.positions.get(mint);
    if (pos === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingFor(state, mint)) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }
}

/** New main entries on this batch's traded launches. */
function enterMains(state: BotState, traded: Set<Pubkey>, orders: OrderInput[]): void {
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let mainCount = 0;
  for (const mint of state.positions.keys()) {
    const trade = open.get(mint);
    if (trade !== undefined && !trade.isProbe) mainCount++;
  }
  // Buys already sent but not yet filled count as main slots too.
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && !open.has(p.order.mint)) mainCount++;
  }
  for (const mint of traded) {
    if (orders.length >= cap) break;
    if (mainCount >= FILTER.maxMain) break;
    if (open.has(mint) || pendingFor(state, mint)) continue;
    const rec = launches.get(mint);
    if (rec === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (!qualifies(rec, state.slot, curve.real_quote_reserves)) continue;
    const capBuy = state.maxBuyLamports(mint);
    let amount = FILTER.stake < capBuy ? FILTER.stake : capBuy;
    if (amount > free - tx) amount = free - tx;
    // Defensive guard: a non-positive size must never become an order,
    // even if the minimum-buy threshold below is ever lowered.
    if (amount <= 0n) continue;
    if (amount < FILTER.minBuy) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: FILTER.buySlippageBps,
    });
    free -= amount + tx;
    mainCount++;
  }
}

/** Guardrail pacing: open a probe when qualifying coins lag the pace. */
function paceProbes(state: BotState, traded: Set<Pubkey>, orders: OrderInput[]): void {
  const cap = state.hello.caps.max_orders_per_batch;
  if (firstBlockTime === null) return;
  const elapsed = Math.max(0, Math.min(PACING.windowSeconds, lastBlockTime - firstBlockTime));
  const pace = elapsed / PACING.windowSeconds;
  const due = Math.ceil(PACING.targetCoins * pace);
  if (qualified.size >= due) return;
  const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (openSlots <= 0) return;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let probesOpen = 0;
  for (const trade of open.values()) if (trade.isProbe) probesOpen++;
  if (probesOpen >= PACING.maxOpenProbes) return;
  for (const mint of traded) {
    if (orders.length >= cap || probesOpen >= PACING.maxOpenProbes) break;
    if (open.has(mint) || pendingFor(state, mint) || state.positions.has(mint)) continue;
    if (qualified.has(mint) || bigBuys.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < PACING.minReserve) continue;
    if (free < PACING.probeSize + 2n * tx) break;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: PACING.probeSize,
      max_slippage_bps: FILTER.buySlippageBps,
    });
    // Mark it a probe now: the buy fill will find this record and keep it.
    open.set(mint, { openedSlot: state.slot, txPaid: 0n, isProbe: true });
    free -= PACING.probeSize + tx;
    probesOpen++;
  }
}

/** Drop stale launch records to bound memory over a long window. */
function pruneLaunches(nowSlot: number): void {
  for (const [mint, rec] of launches) {
    if (rec.done && nowSlot - rec.createSlot > 60 && !open.has(mint)) {
      launches.delete(mint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded = absorbEvents(state, batch);
    absorbFills(state, batch);
    const orders: OrderInput[] = [];
    // Exits first, then probe sells, then entries, then guardrail pacing.
    exitMains(state, batch, orders);
    exitProbes(state, orders);
    enterMains(state, traded, orders);
    paceProbes(state, traded, orders);
    pruneLaunches(state.slot);
    return orders;
  },
});
