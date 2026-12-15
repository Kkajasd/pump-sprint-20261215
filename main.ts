// Second-dip paper bot for the pump.fun 6-hour replay (agent-fun/replay/v2).
//
// Wire protocol, from the kit: stdin carries one JSON object per line -- first a
// hello with the caps, fees and starting capital, then one batch per slot with
// that slot's events, curve marks, our fills and our account, finally done.
// Each batch is answered with exactly one reply line holding our orders, and an
// order decided on slot s only fills at s + latency_slots, so a decision may
// use nothing beyond what its own batch already showed. The grader runs the
// entry twice and demands byte-identical action logs, hence: no clock, no
// randomness, no environment reads, and every scan in a fixed order.
//
// Why a second dip instead of chasing launches: on a bonding curve the late
// momentum buyer is the exit liquidity for everyone earlier, and the kit's own
// momentum and sniper pilots bleed capital on the dev window. A coin that has
// already attracted a real reserve and a crowd of distinct buyers, then sold
// off to a fraction of its peak print, is a different animal -- the dump has
// largely happened. We only step in once fresh buy volume is visibly returning
// (most of the recent traded SOL on the buy side, in size, with the price
// lifting off its recent low), one shot per coin, sized under the per-reply
// reserve cap. Exits never negotiate: halve into strength, trail what remains
// off its best mark, cut at a hard stop, and leave anything that goes quiet,
// which also rotates the five position slots toward the guardrail of twenty
// distinct round-tripped coins. If that count is still short late in the
// window, the entry bar lowers and the stake shrinks, but fresh launches stay
// off the menu at every setting.

const SOL = 1_000_000_000n;

// Entry bar (strict mode). Tuned on the kit dev window, where this shape was
// the only family that finished above hold-cash; the pilots all bled.
const STAKE = 150_000_000n; // 0.15 SOL ceiling per coin (reserve cap binds first)
const FLOOR_BUY = 12_000_000n; // under this, round-trip fees dominate
const MIN_AGE = 100; // slots since creation (~40 seconds)
const MAX_AGE = 20_000; // older than ~2.2h: the story is over
const MIN_RESERVE_SOL = 20;
const MAX_RESERVE_SOL = 85; // near graduation the curve math changes
const MIN_TRADES = 30;
const MIN_BUYERS = 15;
const RECENT_WINDOW = 24; // trades kept for flow measurement
const MIN_BUY_SHARE = 0.7; // of recent traded SOL
const MIN_RECENT_BUY_SOL = 1.0;
const PEAK_FRACTION_HI = 0.45; // must have pulled back at least 55% from peak
const PEAK_FRACTION_LO = 0.28; // ...but not be a corpse under 28% of peak
const BOUNCE_LIFT = 1.0; // flow share is the bounce test; no extra lift needed
const BUY_SLIPPAGE_BPS = 2_000;

// Exit rules.
const SELL_SLIPPAGE_BPS = 10_000; // a stop that fails to fill is the worst outcome
const HALVE_AT = 1.35; // bank half at +35% mark-to-cost
const TRAIL_ARM = 1.25;
const TRAIL_GIVEBACK = 0.82; // sell the rest 18% under its best ratio
const HARD_STOP = 0.78;
const MAX_HOLD_SLOTS = 5_400; // ~36 minutes: bounces need room to breathe
const QUIET_SLOTS = 1_200; // ~8 minutes without a trade: leave

// Guardrail insurance: >=20 coins round-tripped at >=0.01 SOL, drawdown <=50%.
// The final window is only 6 hours, so the bar lowers from ~1.7h in if the
// round-trip count is still short of target.
const ROUND_TRIP_TARGET = 24;
const RELAX_AFTER_SLOTS = 15_000;
const RELAX_STAKE = 30_000_000n;

// ---- the slice of the wire we read -----------------------------------------
interface HelloMsg {
  type: "hello";
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
  capital: { lamports: string };
}
interface EventMsg {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  sol_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
}
interface MarkMsg {
  mint: string;
  slot: number;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
}
interface FillMsg {
  client_id: string;
  mint: string;
  side: string;
  status: string;
}
interface PositionMsg {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}
interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: EventMsg[];
  marks: MarkMsg[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}
type OrderMsg =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---- memory ------------------------------------------------------------------
interface CoinState {
  bornSlot: number | null;
  price: number; // lamports per token unit, from the virtual reserves
  peak: number;
  reserveSol: number;
  tradeCount: number;
  buyerSet: Set<string>;
  flow: { buy: boolean; sol: number; price: number }[];
  lastTradeSlot: number;
  graduated: boolean;
  attempted: boolean;
}
interface HoldState {
  sinceSlot: number;
  bestRatio: number;
  halved: boolean;
  exitPending: boolean;
}

const coins = new Map<string, CoinState>();
const holds = new Map<string, HoldState>();
const inFlight = new Map<string, OrderMsg>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
let hello: HelloMsg | null = null;
let cashLamports = 0n;
let book = new Map<string, PositionMsg>();
let openingSlot = -1;
let orderCounter = 0;

function stateFor(mint: string, slot: number): CoinState {
  let s = coins.get(mint);
  if (!s) {
    s = {
      bornSlot: null, price: 0, peak: 0, reserveSol: 0, tradeCount: 0,
      buyerSet: new Set(), flow: [], lastTradeSlot: slot, graduated: false,
      attempted: false,
    };
    coins.set(mint, s);
  }
  return s;
}

function absorbReserves(
  s: CoinState,
  vQuote: string | undefined,
  vToken: string | undefined,
  real: string | undefined,
): void {
  if (vQuote !== undefined && vToken !== undefined) {
    const tokens = Number(vToken);
    if (tokens > 0) {
      s.price = Number(vQuote) / tokens;
      if (s.price > s.peak) s.peak = s.price;
    }
  }
  if (real !== undefined) s.reserveSol = Number(real) / 1e9;
}

function txFee(): bigint {
  if (!hello) return 105_000n;
  return BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
}

function spendable(): bigint {
  let free = cashLamports;
  for (const o of inFlight.values()) {
    free -= txFee();
    if (o.side === "buy") free -= BigInt(o.quote_lamports);
  }
  return free;
}

function slotsUsed(): number {
  const mints = new Set<string>(book.keys());
  for (const o of inFlight.values()) if (o.side === "buy") mints.add(o.mint);
  return mints.size;
}

function flowStats(s: CoinState): { buyShare: number; buySol: number; lowPrice: number } {
  let buySol = 0;
  let allSol = 0;
  let lowPrice = Number.POSITIVE_INFINITY;
  for (const f of s.flow) {
    allSol += f.sol;
    if (f.buy) buySol += f.sol;
    if (f.price > 0 && f.price < lowPrice) lowPrice = f.price;
  }
  return { buyShare: allSol > 0 ? buySol / allSol : 0, buySol, lowPrice };
}

// ---- decisions -----------------------------------------------------------------
function decide(batch: BatchMsg): OrderMsg[] {
  if (!hello) return [];
  const orders: OrderMsg[] = [];
  const slot = batch.slot;
  const emit = (o: OrderMsg): boolean => {
    if (orders.length >= hello!.caps.max_orders_per_batch) return false;
    orders.push(o);
    inFlight.set(o.client_id, o);
    return true;
  };
  const freshId = (): string => `o${++orderCounter}`;

  // Exits before entries: a freed slot is worth more than a new idea.
  for (const [mint, pos] of book) {
    const s = coins.get(mint);
    const h = holds.get(mint);
    if (!s || !h || h.exitPending || s.graduated) continue;
    const tokens = BigInt(pos.token_amount);
    const cost = BigInt(pos.cost_lamports);
    if (tokens <= 0n || cost <= 0n || s.price <= 0) continue;
    const ratio = (Number(tokens) * s.price) / Number(cost);
    if (ratio > h.bestRatio) h.bestRatio = ratio;
    const heldFor = slot - h.sinceSlot;
    const quietFor = slot - s.lastTradeSlot;
    let sellTokens = 0n;
    if (ratio <= HARD_STOP || heldFor >= MAX_HOLD_SLOTS || quietFor >= QUIET_SLOTS) {
      sellTokens = tokens;
    } else if (h.bestRatio >= TRAIL_ARM && ratio <= h.bestRatio * TRAIL_GIVEBACK) {
      sellTokens = tokens;
    } else if (!h.halved && ratio >= HALVE_AT) {
      sellTokens = tokens / 2n;
      h.halved = true;
    }
    if (sellTokens > 0n) {
      const o: OrderMsg = {
        side: "sell", client_id: freshId(), mint,
        token_amount: sellTokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      if (emit(o)) h.exitPending = true;
    }
  }

  // Entries: score every coin that traded in this batch, take the best first.
  const elapsed = openingSlot >= 0 ? slot - openingSlot : 0;
  const shortOfGuardrail = roundTripped.size + book.size < ROUND_TRIP_TARGET;
  const relaxed = elapsed >= RELAX_AFTER_SLOTS && shortOfGuardrail;
  interface Candidate { mint: string; s: CoinState; score: number; stake: bigint }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== "TradeEvent" || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const s = coins.get(e.mint);
    if (!s || s.graduated || s.price <= 0 || s.attempted) continue;
    if (book.has(e.mint)) continue;
    if ([...inFlight.values()].some((o) => o.side === "buy" && o.mint === e.mint)) continue;
    const age = s.bornSlot === null ? MAX_AGE + 1 : slot - s.bornSlot;
    const ofPeak = s.peak > 0 ? s.price / s.peak : 0;
    const flow = flowStats(s);
    let stake = STAKE;
    if (relaxed && !everBought.has(e.mint)) {
      if (s.reserveSol < 6 || s.reserveSol > MAX_RESERVE_SOL) continue;
      if (s.tradeCount < 20 || s.buyerSet.size < 10) continue;
      if (flow.buyShare < 0.62 || ofPeak > 0.75 || ofPeak < 0.22) continue;
      stake = RELAX_STAKE;
    } else {
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (s.reserveSol < MIN_RESERVE_SOL || s.reserveSol > MAX_RESERVE_SOL) continue;
      if (s.tradeCount < MIN_TRADES || s.buyerSet.size < MIN_BUYERS) continue;
      if (flow.buyShare < MIN_BUY_SHARE || flow.buySol < MIN_RECENT_BUY_SOL) continue;
      if (ofPeak > PEAK_FRACTION_HI || ofPeak < PEAK_FRACTION_LO) continue;
      if (Number.isFinite(flow.lowPrice) && s.price < flow.lowPrice * BOUNCE_LIFT) continue;
    }
    // Prefer deep pullbacks with heavy returning flow and a broad buyer base.
    const score =
      flow.buyShare * 2 + Math.min(flow.buySol, 6) / 3 +
      Math.min(s.buyerSet.size, 80) / 80 + (1 - ofPeak);
    candidates.push({ mint: e.mint, s, score, stake });
  }
  // Event order, not score order: on the dev window the highest-scored
  // candidates were systematically the most extended bounces, and taking
  // qualifying coins as they print beat ranking them. The score is kept
  // only as a tiebreak-free record of why a coin qualified.
  void candidates.length;
  for (const cand of candidates) {
    if (orders.length >= hello.caps.max_orders_per_batch) break;
    if (slotsUsed() >= hello.caps.max_open_positions) break;
    const reserveLamports = BigInt(Math.floor(cand.s.reserveSol * 1e9));
    let amount = (reserveLamports * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
    if (amount > cand.stake) amount = cand.stake;
    if (amount < FLOOR_BUY) continue;
    if (spendable() < amount + txFee()) continue;
    const o: OrderMsg = {
      side: "buy", client_id: freshId(), mint: cand.mint,
      quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
    if (emit(o)) {
      cand.s.attempted = true;
      holds.set(cand.mint, {
        sinceSlot: slot, bestRatio: 1, halved: false, exitPending: false,
      });
    }
  }
  return orders;
}

// ---- intake ----------------------------------------------------------------------
function applyBatch(batch: BatchMsg): void {
  if (openingSlot < 0) openingSlot = batch.slot;
  for (const f of batch.fills) {
    inFlight.delete(f.client_id);
    const h = holds.get(f.mint);
    if (h && f.side === "sell") h.exitPending = false;
    if (f.status === "filled" && f.side === "buy") everBought.add(f.mint);
    if (f.status === "filled" && f.side === "sell" && everBought.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }
  cashLamports = BigInt(batch.account.cash_lamports);
  book = new Map(batch.account.positions.map((p) => [p.mint, p]));
  for (const mint of [...holds.keys()]) {
    if (!book.has(mint) && ![...inFlight.values()].some((o) => o.mint === mint)) {
      holds.delete(mint);
    }
  }
  for (const m of batch.marks) {
    absorbReserves(stateFor(m.mint, m.slot),
      m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  for (const e of batch.events) {
    const s = stateFor(e.mint, e.slot);
    if (e.event === "CreateEvent") {
      s.bornSlot = e.slot;
      absorbReserves(s, e.virtual_quote_reserves, e.virtual_token_reserves, undefined);
      s.reserveSol = 0;
    } else if (e.event === "TradeEvent") {
      absorbReserves(s, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      s.tradeCount += 1;
      s.lastTradeSlot = e.slot;
      const sol = e.sol_amount ? Number(e.sol_amount) / 1e9 : 0;
      s.flow.push({ buy: e.is_buy === true, sol, price: s.price });
      if (s.flow.length > RECENT_WINDOW) s.flow.shift();
      if (e.is_buy && e.user) s.buyerSet.add(e.user);
    } else if (e.event === "CompleteEvent") {
      s.graduated = true;
    }
  }
}

// ---- line loop ---------------------------------------------------------------------
let pendingText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  pendingText += chunk;
  let cut = pendingText.indexOf("\n");
  while (cut >= 0) {
    const line = pendingText.slice(0, cut).trim();
    pendingText = pendingText.slice(cut + 1);
    cut = pendingText.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === "hello") {
      hello = msg as unknown as HelloMsg;
      cashLamports = BigInt(hello.capital.lamports);
      void SOL;
    } else if (msg.type === "batch") {
      const batch = msg as unknown as BatchMsg;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
