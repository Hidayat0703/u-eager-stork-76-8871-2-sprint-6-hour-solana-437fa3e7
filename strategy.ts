import type { Batch, Bot, BotState, ChainEvent, OrderInput } from './vendor/makefun-bot.ts';

export type Settings = {
  minBuyers: number;
  maxBuyers: number;
  minRunup: number;
  maxRunup: number;
  minReserveSol: number;
  minAge: number;
  maxAge: number;
  minTrades: number;
  minFlowSol: number;
  flowSlots: number;
  takeProfit: number;
  stopLoss: number;
  holdSlots: number;
  trailBps: number;
  trailArm: number;
  stakeSol: number;
  includeCreator: boolean;
  requireFreshBuy: boolean;
  skipCreatorSales: boolean;
};

export const DEFAULTS: Settings = {
  minBuyers: 2,
  maxBuyers: 2,
  minRunup: 0,
  maxRunup: 1000000,
  minReserveSol: 1,
  minAge: 0,
  maxAge: 100,
  minTrades: 1,
  minFlowSol: -1000,
  flowSlots: 20,
  takeProfit: 1000,
  stopLoss: 1500,
  holdSlots: 8,
  trailBps: 0,
  trailArm: 1500,
  stakeSol: 0.2,
  includeCreator: true,
  requireFreshBuy: false,
  skipCreatorSales: true,
};

type Observation = {
  birth: number;
  initialPrice: number;
  buyers: Set<string>;
  prints: number;
  flow: Array<[number, number]>;
  fees: number;
  creator: string;
  lastWasBuy: boolean;
  creatorSold: boolean;
};

const units = (sol: number) => BigInt(Math.floor(sol * 1000000000));
const price = (quote: bigint, tokens: bigint) => tokens > 0n ? Number(quote) / Number(tokens) : 0;

export function createStrategy(overrides: Partial<Settings> = {}): Bot {
  const cfg = { ...DEFAULTS, ...overrides };
  const tape = new Map<string, Observation>();
  const tried = new Set<string>();
  const entries = new Map<string, number>();
  const peaks = new Map<string, bigint>();
  let bestEquity = 10000000000n;

  function observe(event: ChainEvent): void {
    if (event.event === 'CreateEvent') {
      tape.set(event.mint, {
        birth: event.slot,
        initialPrice: price(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        buyers: new Set(),
        prints: 0,
        flow: [],
        fees: 125,
        creator: event.creator,
        lastWasBuy: false,
        creatorSold: false,
      });
    }
    if (event.event === 'TradeEvent' && tape.has(event.mint)) {
      const row = tape.get(event.mint)!;
      row.prints += 1;
      if (event.is_buy && (cfg.includeCreator || event.user !== row.creator)) row.buyers.add(event.user);
      row.lastWasBuy = event.is_buy;
      row.creatorSold ||= !event.is_buy && event.user === row.creator;
      row.flow.push([event.slot, Number(event.quote_amount) / 1000000000 * (event.is_buy ? 1 : -1)]);
      row.flow = row.flow.filter(([slot]) => slot >= event.slot - cfg.flowSlots);
      row.fees = Number(event.fee_basis_points) + Number(event.creator_fee_basis_points);
    }
    if (event.event === 'CompleteEvent') tried.add(event.mint);
  }

  function liquidation(state: BotState, mint: string, amount: bigint): bigint {
    const curve = state.curves.get(mint);
    if (!curve || amount === 0n) return 0n;
    const gross = amount * curve.virtual_quote_reserves / (curve.virtual_token_reserves + amount);
    const bounded = gross < curve.real_quote_reserves ? gross : curve.real_quote_reserves;
    const bps = BigInt(tape.get(mint)?.fees || state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
    const proceeds = bounded - (bounded * bps + 9999n) / 10000n - state.txFeeLamports();
    return proceeds > 0n ? proceeds : 0n;
  }

  function decide(state: BotState, batch: Batch): OrderInput[] {
    batch.events.forEach(observe);
    batch.fills.filter(fill => fill.status === 'filled').forEach(fill => {
      if (fill.side === 'buy') entries.set(fill.mint, fill.slot);
      else if (!state.positions.has(fill.mint)) {
        entries.delete(fill.mint);
        peaks.delete(fill.mint);
      }
    });
    const busy = new Set([...state.pending.values()].map(pending => pending.order.mint));
    const orders: OrderInput[] = [];
    let equity = state.cash;

    for (const [mint, holding] of state.positions) {
      const value = liquidation(state, mint, holding.token_amount);
      equity += value;
      const previous = peaks.get(mint) ?? holding.cost_lamports;
      const peak = value > previous ? value : previous;
      peaks.set(mint, peak);
      const age = batch.slot - (entries.get(mint) ?? batch.slot);
      const reasons = [
        value * 10000n >= holding.cost_lamports * BigInt(10000 + cfg.takeProfit),
        value * 10000n <= holding.cost_lamports * BigInt(10000 - cfg.stopLoss),
        age >= cfg.holdSlots,
        cfg.trailBps > 0 && peak * 10000n >= holding.cost_lamports * BigInt(10000 + cfg.trailArm)
          && value * 10000n <= peak * BigInt(10000 - cfg.trailBps),
      ];
      if (reasons.some(Boolean) && !busy.has(mint)) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 9000 });
      }
    }
    if (equity > bestEquity) bestEquity = equity;
    if (equity * 100n < bestEquity * 65n) return orders;

    const changed = [...new Set(batch.events.filter(e => e.event === 'TradeEvent').map(e => e.mint))];
    const candidates = changed.filter(mint => tape.has(mint) && !tried.has(mint) && !busy.has(mint))
      .filter(mint => !state.positions.has(mint))
      .map(mint => ({ mint, row: tape.get(mint)!, curve: state.curves.get(mint)! }))
      .filter(({ row, curve }) => curve && !curve.complete && row.initialPrice > 0)
      .filter(({ row }) => (!cfg.requireFreshBuy || row.lastWasBuy) && (!cfg.skipCreatorSales || !row.creatorSold))
      .filter(({ row }) => row.buyers.size >= cfg.minBuyers && row.buyers.size <= cfg.maxBuyers && row.prints >= cfg.minTrades)
      .filter(({ row }) => batch.slot - row.birth >= cfg.minAge && batch.slot - row.birth <= cfg.maxAge)
      .filter(({ curve }) => curve.real_quote_reserves >= units(cfg.minReserveSol))
      .filter(({ row, curve }) => {
        const runup = (price(curve.virtual_quote_reserves, curve.virtual_token_reserves) / row.initialPrice - 1) * 10000;
        return runup >= cfg.minRunup && runup <= cfg.maxRunup;
      })
      .filter(({ row }) => row.flow.filter(([slot]) => slot >= batch.slot - cfg.flowSlots)
        .reduce((sum, [, sol]) => sum + sol, 0) >= cfg.minFlowSol)
      .sort((a, b) => a.row.birth - b.row.birth || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

    let available = state.freeCashLamports() - BigInt(orders.length) * state.txFeeLamports();
    let vacancies = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const { mint } of candidates) {
      if (vacancies <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const requested = units(cfg.stakeSol);
      const cap = state.maxBuyLamports(mint);
      const budget = available > state.txFeeLamports() ? available - state.txFeeLamports() : 0n;
      const size = [requested, cap, budget].reduce((a, b) => a < b ? a : b);
      if (size < 10000000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 500 });
      tried.add(mint);
      available -= size + state.txFeeLamports();
      vacancies -= 1;
    }
    return orders;
  }

  return { onBatch: decide };
}
