// Second-Wave Scalpel — a selective pump.fun paper-trading bot.
//
// Idea: most launches die; the first buyer wave is mostly noise and manipulation.
// This bot waits for a *second wave*: many distinct buyers, buy volume clearly
// ahead of sell volume, no single wallet (creator included) dominating flow,
// price already confirmed up from launch but not yet parabolic, and momentum
// still positive over the last few hundred slots without a blow-off spike.
// Only then does it buy, sized by signal strength and always inside the
// harness size cap (1% of real reserve).
//
// Exits are mechanical: a take-profit ladder, a trailing stop once in profit,
// a hard stop-loss, a stale-position time exit, a max-hold exit, and a
// flow-reversal / reserve-drain exit. A small "probe" tier with relaxed entry
// rules exists only to satisfy the >=20 distinct-coin round-trip guardrail if
// the window is quiet; probes are tiny and exit fast.
//
// Deterministic: fixed thresholds, no clock, no randomness, no network.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry thresholds (normal tier) ----
const MIN_AGE_SLOTS = 25; // let the first wave print before judging
const MAX_AGE_SLOTS = 12000; // ~24 min: after that the move is usually over
const MIN_BUYERS = 14;
const MIN_BUY_TRADES = 18;
const MAX_SELL_SHARE = 0.32; // sellVol / buyVol
const MAX_SINGLE_BUY_SHARE = 0.34; // largest buy / buyVol
const MAX_CREATOR_SHARE = 0.28; // creator buys / buyVol
const MIN_PRICE_MULT = 1.45; // vs launch price: confirmation
const MAX_PRICE_MULT = 4.2; // vs launch price: not late
const MIN_REAL_SOL = 3.0; // reserve floor so the 1% cap allows a real stake
const MAX_REAL_SOL = 70;
const MOM_LOOKBACK = 220; // slots
const MIN_MOM = 0.0; // price change over lookback
const MAX_MOM = 0.25; // above this is a blow-off, not an entry
const MAX_PEAK_DRAWDOWN = 0.16; // price vs its own peak
const RECENT_SLOTS = 180;
const MAX_RECENT_SELL_SHARE = 0.22;

// ---- probe tier (guardrail pacing only) ----
const PROBE_START_ELAPSED = 17000; // slots into the window
const PROBE2_START_ELAPSED = 35000;
const GUARDRAIL_COINS = 20;

// ---- sizing ----
const STAKE_STRONG = 0.4;
const STAKE_NORMAL = 0.28;
const STAKE_PROBE = 0.015;
const MIN_STAKE = 0.012; // comfortably above the 0.01 round-trip floor

// ---- exits ----
const STOP_LOSS = 0.90; // value/cost
const TP1_MULT = 1.30;
const TP1_FRACTION = 0.5;
const TP2_MULT = 1.5;
const TRAIL_ARM = 1.14; // peak value/cost that arms the trailing stop
const TRAIL_DROP = 0.13; // exit if value falls this far below peak value
const STALE_SLOTS = 500;
const STALE_MAX_MULT = 1.05;
const MAX_HOLD_SLOTS = 2600;
const RESERVE_DRAIN = 0.72; // real reserve vs entry reserve

interface Flow {
  slot: number;
  buy: number;
  sell: number;
}

interface Coin {
  creator: string;
  createdSlot: number;
  launchPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  buyVol: number;
  sellVol: number;
  buyTrades: number;
  largestBuy: number;
  creatorBuyVol: number;
  buyers: Set<string>;
  sellers: Set<string>;
  flow: Flow[];
  prices: { slot: number; price: number }[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryReserve: number;
  peakMult: number;
  tp1Done: boolean;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const heldInfo = new Map<string, Held>();
const entered = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const closed = new Set<string>(); // mints fully exited after entering
const attempts = new Map<string, number>();
const probeMints = new Set<string>();
let firstSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function recentFlow(coin: Coin, nowSlot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const f of coin.flow) {
    if (nowSlot - f.slot <= RECENT_SLOTS) {
      buy += f.buy;
      sell += f.sell;
    }
  }
  return { buy, sell };
}

function momentum(coin: Coin, nowSlot: number): number | null {
  // Price at/just before nowSlot-MOM_LOOKBACK, from recorded trade prices.
  const target = nowSlot - MOM_LOOKBACK;
  let base: number | null = null;
  for (const p of coin.prices) {
    if (p.slot <= target) base = p.price;
    else break;
  }
  if (base === null || base <= 0) return null;
  return coin.price / base - 1;
}

/** Signal strength 0 = no entry, 1 = normal, 2 = strong. */
function signal(coin: Coin, nowSlot: number): number {
  const age = nowSlot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return 0;
  if (coin.complete) return 0;
  if (coin.buyers.size < MIN_BUYERS || coin.buyTrades < MIN_BUY_TRADES) return 0;
  if (coin.buyVol <= 0) return 0;
  if (coin.sellVol / coin.buyVol > MAX_SELL_SHARE) return 0;
  if (coin.largestBuy / coin.buyVol > MAX_SINGLE_BUY_SHARE) return 0;
  if (coin.creatorBuyVol / coin.buyVol > MAX_CREATOR_SHARE) return 0;
  if (coin.sellers.size > Math.max(3, coin.buyers.size * 0.55)) return 0;
  if (coin.realSol < MIN_REAL_SOL || coin.realSol > MAX_REAL_SOL) return 0;
  if (coin.launchPrice <= 0) return 0;
  const mult = coin.price / coin.launchPrice;
  if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) return 0;
  if (coin.peakPrice > 0 && coin.price / coin.peakPrice < 1 - MAX_PEAK_DRAWDOWN) return 0;
  const mom = momentum(coin, nowSlot);
  if (mom === null || mom < MIN_MOM || mom > MAX_MOM) return 0;
  const recent = recentFlow(coin, nowSlot);
  if (recent.buy <= 0) return 0;
  if (recent.sell / recent.buy > MAX_RECENT_SELL_SHARE) return 0;

  let score = 0;
  if (coin.buyers.size >= 16) score++;
  if (coin.sellVol / coin.buyVol <= 0.18) score++;
  if (mom >= 0.12 && mom <= 0.5) score++;
  if (mult >= 1.6 && mult <= 3.0) score++;
  if (coin.realSol >= 5) score++;
  return score >= 3 ? 2 : 1;
}

/** Relaxed probe entry: still demands real multi-buyer flow, just less of it. */
function probeSignal(coin: Coin, nowSlot: number, desperate: boolean): boolean {
  const age = nowSlot - coin.createdSlot;
  if (age < 15 || age > (desperate ? 20000 : 15000) || coin.complete) return false;
  if (coin.buyers.size < (desperate ? 5 : 9)) return false;
  if (coin.buyVol <= 0) return false;
  if (coin.sellVol / coin.buyVol > (desperate ? 0.5 : 0.36)) return false;
  if (coin.largestBuy / coin.buyVol > 0.42) return false;
  if (coin.creatorBuyVol / coin.buyVol > 0.35) return false;
  if (coin.realSol < 1.6 || coin.realSol > 90) return false;
  if (coin.launchPrice <= 0) return false;
  const mult = coin.price / coin.launchPrice;
  if (mult < 1.25 || mult > 4.5) return false;
  if (coin.peakPrice > 0 && coin.price / coin.peakPrice < 0.84) return false;
  const recent = recentFlow(coin, nowSlot);
  if (recent.buy <= 0 || recent.sell / recent.buy > (desperate ? 0.5 : 0.32)) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (firstSlot < 0) firstSlot = nowSlot;
    const elapsed = nowSlot - firstSlot;

    // Fold fills into bookkeeping.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        entered.add(f.mint);
        const coin = coins.get(f.mint);
        if (!heldInfo.has(f.mint)) {
          heldInfo.set(f.mint, {
            entrySlot: f.slot,
            entryReserve: coin ? coin.realSol : 0,
            peakMult: 1,
            tp1Done: false,
            probe: probeMints.has(f.mint),
          });
        }
      }
    }

    // Fold events into per-coin flow stats.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            launchPrice: p,
            price: p,
            peakPrice: p,
            realSol: 0,
            buyVol: 0,
            sellVol: 0,
            buyTrades: 0,
            largestBuy: 0,
            creatorBuyVol: 0,
            buyers: new Set(),
            sellers: new Set(),
            flow: [],
            prices: [],
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coin = {
            creator: e.creator,
            createdSlot: e.slot,
            launchPrice: p,
            price: p,
            peakPrice: p,
            realSol: 0,
            buyVol: 0,
            sellVol: 0,
            buyTrades: 0,
            largestBuy: 0,
            creatorBuyVol: 0,
            buyers: new Set(),
            sellers: new Set(),
            flow: [],
            prices: [],
            complete: false,
          };
          coins.set(e.mint, coin);
        }
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        coin.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
        coin.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (e.is_buy) {
          coin.buyVol += amt;
          coin.buyTrades++;
          if (amt > coin.largestBuy) coin.largestBuy = amt;
          coin.buyers.add(e.user);
          if (e.user === coin.creator) coin.creatorBuyVol += amt;
          coin.flow.push({ slot: e.slot, buy: amt, sell: 0 });
        } else {
          coin.sellVol += amt;
          coin.sellers.add(e.user);
          coin.flow.push({ slot: e.slot, buy: 0, sell: amt });
        }
        coin.prices.push({ slot: e.slot, price: coin.price });
        // Keep memory bounded: flow/prices only need recent history.
        while (coin.flow.length > 0 && nowSlot - coin.flow[0].slot > RECENT_SLOTS + 60) coin.flow.shift();
        while (coin.prices.length > 2 && nowSlot - coin.prices[1].slot > MOM_LOOKBACK + 120) coin.prices.shift();
        if (!touched.includes(e.mint)) touched.push(e.mint);
      } else {
        const coin = coins.get(e.mint);
        if (coin) coin.complete = true;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (!curve || curve.complete) continue;
      const info = heldInfo.get(mint) ?? {
        entrySlot: nowSlot,
        entryReserve: coin ? coin.realSol : 0,
        peakMult: 1,
        tp1Done: false,
        probe: probeMints.has(mint),
      };
      heldInfo.set(mint, info);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = (Number(pos.token_amount) * price) / SOL;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const mult = value / cost;
      if (mult > info.peakMult) info.peakMult = mult;
      const holdSlots = nowSlot - info.entrySlot;

      let sellFraction = 0;
      if (mult <= (info.probe ? 0.88 : STOP_LOSS)) sellFraction = 1;
      else if (mult >= TP2_MULT) sellFraction = 1;
      else if (info.peakMult >= TRAIL_ARM && mult <= info.peakMult * (1 - TRAIL_DROP)) sellFraction = 1;
      else if (!info.tp1Done && mult >= (info.probe ? 1.2 : TP1_MULT)) sellFraction = TP1_FRACTION;
      else if (holdSlots >= (info.probe ? 2200 : MAX_HOLD_SLOTS)) sellFraction = 1;
      else if (holdSlots >= STALE_SLOTS && mult <= STALE_MAX_MULT) sellFraction = 1;
      else if (
        info.entryReserve > 0 &&
        coin &&
        coin.realSol < info.entryReserve * RESERVE_DRAIN &&
        mult < 1.05
      )
        sellFraction = 1;
      else if (coin && mult < info.peakMult * 0.9 && info.peakMult >= 1.12) {
        const recent = recentFlow(coin, nowSlot);
        if (recent.sell > recent.buy * 1.2 && recent.sell > 0.05) sellFraction = 1;
      }

      if (sellFraction > 0) {
        const tokens =
          sellFraction >= 1
            ? pos.token_amount
            : (pos.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 1800 });
          if (sellFraction >= 1) {
            closed.add(mint);
            heldInfo.delete(mint);
          } else {
            info.tp1Done = true;
          }
        }
      }
    }

    // ---- entries ----
    const roundTrips = new Set<string>([...entered].filter((m) => closed.has(m) || state.positions.has(m)));
    const needProbes = roundTrips.size + state.committedPositionCount() < GUARDRAIL_COINS;
    const probing = needProbes && elapsed >= PROBE_START_ELAPSED;
    const desperate = needProbes && elapsed >= PROBE2_START_ELAPSED;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Strongest signals first among coins touched this batch.
    const candidates: { mint: string; strength: number; probe: boolean }[] = [];
    for (const mint of touched) {
      if (entered.has(mint) || closed.has(mint) || pendingBuy.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if ((attempts.get(mint) ?? 0) >= 2) continue;
      const coin = coins.get(mint);
      if (!coin) continue;
      const s = signal(coin, nowSlot);
      if (s > 0) candidates.push({ mint, strength: s, probe: false });
      else if (probing && probeSignal(coin, nowSlot, desperate))
        candidates.push({ mint, strength: 0, probe: true });
    }
    candidates.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const cap = state.maxBuyLamports(cand.mint);
      const targetSol = cand.probe ? STAKE_PROBE : cand.strength >= 2 ? STAKE_STRONG : STAKE_NORMAL;
      const target = BigInt(Math.round(targetSol * SOL));
      const amount = cap < target ? cap : target;
      if (amount < BigInt(Math.round(MIN_STAKE * SOL))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 900 });
      attempts.set(cand.mint, (attempts.get(cand.mint) ?? 0) + 1);
      if (cand.probe) probeMints.add(cand.mint);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
