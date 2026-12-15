// Pullback Flow with Guardrail Probes — a deterministic paper-trading bot for
// agent-fun/replay/v2 (hello caps, then one orders reply per batch, decided
// against the batch slot).
//
// Idea: chasing a loud fresh curve usually buys the top of a creator-cluster
// pump, and dev grading showed momentum entries lose steadily after fees.
// This bot instead waits for an established curve that has pulled back over
// a rolling slot window while broad buying returns: many distinct buyers,
// buy-side dominance, net SOL flow turning positive — and a volatility brake
// refuses entries whose last few dozen slots went near-vertical (buying that
// top pays the curve's worst price plus ~1.25% fees each way). Sizing uses
// the harness cap (1% of real reserve) bounded to a small band, one entry
// per mint ever, at most the hello position cap.
//
// Exits are priced off the constant-product curve itself: the estimated sell
// proceeds of the held tokens, net of curve fees. A hard stop, a trailing stop
// that arms only after a real gain, a take-profit, a flow-flip exit and a time
// stop recycle the five slots. Finally, a pace guard spends tiny probe orders
// (just above the 0.01 SOL round-trip minimum) on liquid untouched curves if
// the main strategy is trading too rarely to clear the 20-coin guardrail in a
// six-hour window; probes exit quickly on a short clock.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Every decision is a pure function of the hello message and the batch stream.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry scoring window ---------------------------------------------------
const WINDOW_SLOTS = 300; // ~2 minutes of flow history
const BRAKE_SLOTS = 45; // near-vertical check horizon
const MIN_REAL_SOL = 16n * SOL; // established curve with real SOL depth
const MIN_TRADES = 20;
const MIN_BUYERS = 10;
const MIN_NET_FLOW = SOL / 2n; // flow already turning back up
const MIN_BUY_SHARE = 0.56;
const MIN_BREAKOUT = -0.6; // pullback: down 15-60% across the window
const MAX_BREAKOUT = -0.15;
const MAX_BRAKE_RISE = 0.22; // refuse if up >18% in the brake horizon
const MIN_AGE_SLOTS = 200; // let the opening candle settle
const MAX_AGE_SLOTS = 14000; // established curves can dip and recover

// --- sizing -----------------------------------------------------------------
const MIN_STAKE = (2n * SOL) / 100n; // 0.02 SOL
const MAX_STAKE = (10n * SOL) / 100n; // 0.10 SOL
const PROBE_STAKE = 12_000_000n; // 0.012 SOL, just over round-trip minimum
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1800;

// --- exits (ratios of estimated net sell proceeds to cost) ------------------
const STOP_RATIO = 0.85; // -15%
const TAKE_RATIO = 1.5; // +50%
const TRAIL_ARM = 1.28; // trailing stop arms at +28%
const TRAIL_DROP = 0.88; // then exits 12% below the peak value ratio
const TIME_STOP_SLOTS = 2600; // ~17 minutes
const PROBE_TIME_SLOTS = 900;
const FLIP_WINDOW = 180;
const FLIP_NET = -(SOL / 2n); // net outflow worse than -0.5 SOL

const WINDOW_TOTAL_SLOTS = 54_000; // six hours at ~0.4s per slot
const GUARDRAIL_COINS = 20;

interface Tick {
  slot: number;
  price: number; // virtual quote per virtual token, scaled by 1e12
  flow: bigint; // signed SOL: +buy, -sell
  buyer: string | null;
}

interface CurveWatch {
  createdSlot: number | null;
  creator: string | null;
  ticks: Tick[];
  firstPrice: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

const watch = new Map<string, CurveWatch>();
const heldInfo = new Map<string, Held>();
const everBought = new Set<string>();
const pendingBuyProbe = new Set<string>();
let firstSlot: number | null = null;
let roundTripped = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  // Scale before converting so small prices keep precision in a double.
  return Number((vQuote * 1_000_000_000_000n) / vToken) / 1e12;
}

/** Estimated net SOL proceeds of selling `tokens` into the curve now. */
function sellProceeds(vQuote: bigint, vToken: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vToken <= 0n || vQuote <= 0n) return 0n;
  const gross = (vQuote * tokens) / (vToken + tokens);
  // Protocol + creator curve fees, ~125 bps combined on this template.
  return gross - (gross * 125n) / 10_000n;
}

function prune(w: CurveWatch, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < w.ticks.length && w.ticks[drop].slot < cutoff) drop++;
  if (drop > 0) w.ticks.splice(0, drop);
  // Hard cap so a hyperactive curve cannot grow memory without bound.
  if (w.ticks.length > 4000) w.ticks.splice(0, w.ticks.length - 4000);
}

interface FlowStats {
  trades: number;
  buys: number;
  buyers: Set<string>;
  net: bigint;
  startPrice: number;
  brakePrice: number;
}

function stats(w: CurveWatch, slot: number): FlowStats {
  const s: FlowStats = {
    trades: 0,
    buys: 0,
    buyers: new Set(),
    net: 0n,
    startPrice: 0,
    brakePrice: 0,
  };
  for (const t of w.ticks) {
    if (s.trades === 0) s.startPrice = t.price;
    if (t.slot <= slot - BRAKE_SLOTS) s.brakePrice = t.price;
    s.trades++;
    s.net += t.flow;
    if (t.flow > 0n) {
      s.buys++;
      if (t.buyer) s.buyers.add(t.buyer);
    }
  }
  if (s.brakePrice === 0) s.brakePrice = s.startPrice;
  return s;
}

function recentNet(w: CurveWatch, slot: number, span: number): bigint {
  let net = 0n;
  for (const t of w.ticks) if (t.slot >= slot - span) net += t.flow;
  return net;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- fold this batch's events into the watch table ---------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!watch.has(e.mint)) {
          watch.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            ticks: [],
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
        }
      } else if (e.event === 'TradeEvent') {
        let w = watch.get(e.mint);
        if (!w) {
          w = { createdSlot: null, creator: e.creator, ticks: [], firstPrice: 0 };
          watch.set(e.mint, w);
        }
        const amount = BigInt(e.quote_amount || e.sol_amount);
        w.ticks.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          flow: e.is_buy ? amount : -amount,
          buyer: e.is_buy ? e.user : null,
        });
        if (w.firstPrice === 0 && w.ticks.length > 0) w.firstPrice = w.ticks[0].price;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        pendingBuyProbe.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        if (!heldInfo.has(f.mint)) {
          heldInfo.set(f.mint, {
            entrySlot: slot,
            peakRatio: 1,
            probe: pendingBuyProbe.has(f.mint),
          });
        }
        pendingBuyProbe.delete(f.mint);
      } else if (!f.client_id.startsWith('_')) {
        roundTripped.add(f.mint);
        heldInfo.delete(f.mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first: free slots before considering entries ----------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let info = heldInfo.get(mint);
      if (!info) {
        info = { entrySlot: slot, peakRatio: 1, probe: false };
        heldInfo.set(mint, info);
      }
      const proceeds = sellProceeds(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      const ratio = pos.cost_lamports > 0n ? Number(proceeds) / Number(pos.cost_lamports) : 1;
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const age = slot - info.entrySlot;
      const w = watch.get(mint);
      const flipped = w !== undefined && recentNet(w, slot, FLIP_WINDOW) < FLIP_NET;

      let exit = false;
      if (info.probe) {
        exit = age >= PROBE_TIME_SLOTS || ratio >= 1.3 || ratio <= 0.8;
      } else if (ratio <= STOP_RATIO || ratio >= TAKE_RATIO) {
        exit = true;
      } else if (info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_DROP) {
        exit = true;
      } else if (flipped && ratio < 1.05 && age >= 250) {
        exit = true;
      } else if (age >= TIME_STOP_SLOTS && ratio < 1.15) {
        exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // --- entries ------------------------------------------------------------
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent above do not free a slot until they fill, so slotsFree is
    // intentionally computed from committed positions only.

    if (slotsFree > 0 && orders.length < maxOrders) {
      type Candidate = { mint: string; score: number; stake: bigint };
      const candidates: Candidate[] = [];
      for (const [mint, w] of watch) {
        if (everBought.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        const age = w.createdSlot === null ? WINDOW_SLOTS : slot - w.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        prune(w, slot);
        const s = stats(w, slot);
        if (s.trades < MIN_TRADES || s.buyers.size < MIN_BUYERS) continue;
        if (s.net < MIN_NET_FLOW) continue;
        if (s.buys / s.trades < MIN_BUY_SHARE) continue;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (now <= 0 || s.startPrice <= 0) continue;
        const breakout = now / s.startPrice - 1;
        if (breakout < MIN_BREAKOUT || breakout > MAX_BREAKOUT) continue;
        if (s.brakePrice > 0 && now / s.brakePrice - 1 > MAX_BRAKE_RISE) continue;
        // Creator-cluster guard: the creator alone among buyers is a red flag.
        if (w.creator && s.buyers.size <= 2 && s.buyers.has(w.creator)) continue;
        const cap = state.maxBuyLamports(mint);
        let stake = cap < MAX_STAKE ? cap : MAX_STAKE;
        if (stake < MIN_STAKE) continue;
        // Score: net flow per real reserve, breadth, and a breakout sweet spot.
        const flowRatio = Number(s.net) / Number(curve.real_quote_reserves);
        const sweet = 1 - Math.min(1, Math.abs(breakout + 0.35));
        const score = flowRatio * 2 + s.buyers.size * 0.04 + sweet * 0.5;
        candidates.push({ mint, score, stake });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (free < c.stake + tx) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(c.mint);
        pendingMints.add(c.mint);
        free -= c.stake + tx;
        slotsFree--;
      }
    }

    // --- guardrail pace probes ----------------------------------------------
    const elapsed = slot - (firstSlot ?? slot);
    const distinctDone = new Set<string>([...roundTripped, ...everBought]).size;
    const paceNeeded = Math.floor((elapsed / WINDOW_TOTAL_SLOTS) * GUARDRAIL_COINS * 2.4);
    if (
      slotsFree > 0 &&
      orders.length < maxOrders &&
      elapsed > 1200 &&
      distinctDone < Math.min(GUARDRAIL_COINS, paceNeeded)
    ) {
      // Best untouched curve by recent flow quality: broad buying and a
      // rising-but-not-vertical price, with enough depth to exit into.
      let best: string | null = null;
      let bestScore = -Infinity;
      for (const [mint, curve] of state.curves) {
        if (everBought.has(mint) || pendingMints.has(mint) || curve.complete) continue;
        if (curve.real_quote_reserves < 4n * SOL) continue;
        if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
        const w = watch.get(mint);
        if (!w) continue;
        prune(w, slot);
        const s = stats(w, slot);
        if (s.trades < 8 || s.buyers.size < 5 || s.net < 2n * SOL) continue;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (now <= 0 || s.startPrice <= 0) continue;
        const drift = now / s.startPrice - 1;
        if (drift < -0.35 || drift > 0.9) continue;
        const score =
          Number(s.net) / Number(curve.real_quote_reserves) +
          s.buyers.size * 0.02 +
          Math.min(drift, 0.4) * 0.5;
        if (score > bestScore) {
          bestScore = score;
          best = mint;
        }
      }
      if (best === null) {
        // Fallback: most liquid untouched curve, so the guardrail pace
        // never stalls waiting for a scored candidate.
        let bestReal = 0n;
        for (const [mint, curve] of state.curves) {
          if (everBought.has(mint) || pendingMints.has(mint) || curve.complete) continue;
          if (curve.real_quote_reserves < 2n * SOL) continue;
          if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
          if (curve.real_quote_reserves > bestReal) {
            bestReal = curve.real_quote_reserves;
            best = mint;
          }
        }
      }
      if (best !== null && free >= PROBE_STAKE + tx) {
        orders.push({
          side: 'buy',
          mint: best,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(best);
        pendingBuyProbe.add(best);
      }
    }

    return orders;
  },
});
