/**
 * Points mode (src/trader/points.ts), run with the app's own code on Binance 1-minute BTC.
 * Points build up minute by minute; buy at +30 (sell short at −30); sell at −1% or when the points
 * turn. 0.5% of the account at risk a trade. Compared:
 *   all      every signal the bot would take
 *   learner  what the app does: the learner reads the candles day by day and skips a signal only
 *            once it has earned trust (its earlier skips clearly lost)
 *   eager    the same network skipping whatever it expects to lose, trusted or not
 *   placebo  "eager" trained on shuffled results (3 seeds): if it does as well, the learning is noise
 *
 * Findings: before fees each trade earned +0.1% to +0.3%; after 0.24% of fees, every signal made
 * −0.8%, −8.3%, +0.7% on the three periods. "learner" almost never earned trust and changed
 * nothing; "eager" made +1.3%, −1.2%, 0.0%, ahead of every signal and of the placebo (−0.1%, −3.6%,
 * +0.1%), so the app's Points mode skips from the learner's 100th result. Still a loss after fees.
 *
 *   DATA=BTCUSDT.csv npx vite-node scripts/points-research.ts
 */
import { readFileSync } from 'node:fs';
import type { Candle } from '../src/types';
import { POINTS, createPointsLearner, learnPoints, pointsInputs, pointsOutcome, pointsSignal, readPoints } from '../src/trader/points';
import { createBrain, learnResult, trusted, wouldSkip } from '../src/trader/brain';

const utc = (s: string) => Date.parse(s + 'Z') / 1000;
const bars: Candle[] = readFileSync(process.env.DATA!, 'utf8').split('\n').slice(1).filter(Boolean).map((l) => {
  const [time, open, high, low, close, volume] = l.split(',').map(Number);
  return { time, open, high, low, close, volume };
});
const P: Record<string, [number, number]> = {
  'Mar 2025 – Mar 2026': [utc('2025-03-01T00:00:00'), utc('2026-04-01T00:00:00')],
  'Apr – Oct 26, 2026': [utc('2026-04-01T00:00:00'), utc('2026-10-27T00:00:00')],
  'Oct 27 – Nov 14, 2026': [utc('2026-10-27T00:00:00'), bars[bars.length - 1].time + 60],
};
const chart = readPoints(bars);
type Sig = { i: number; side: 1 | -1; j: number; net: number; r: number };
const signalsFor = (costPct: number): Sig[] => {
  const out: Sig[] = [];
  for (let i = 0; i < bars.length; i++) {
    const side = pointsSignal(chart, i);
    const res = side ? pointsOutcome(bars, chart, i, side, costPct) : null;
    if (side && res) out.push({ i, side, ...res });
  }
  return out;
};

/** The app's learner, fed three days of candles at a time, a day apart: skip and trust at each signal. */
function appView(costPct: number) {
  const view = new Map<number, boolean>();
  let learner = createPointsLearner();
  for (let end = 1440 * 3; end < bars.length + 1440; end += 1440) {
    learner = learnPoints(learner, bars.slice(end - 1440 * 3, Math.min(end, bars.length)), costPct);
    const isTrusted = trusted(learner.brain);
    for (const p of learner.pending) if (!view.has(p.time)) view.set(p.time, p.skip && isTrusted);
  }
  return view;
}

/** The network skipping freely, walking forward; with `seed`, it learns shuffled results. */
function eagerView(sigs: Sig[], seed?: number) {
  const rs = sigs.map((s) => s.r);
  if (seed !== undefined) {
    let s = seed;
    const rand = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    for (let k = rs.length - 1; k > 0; k--) {
      const m = Math.floor(rand() * (k + 1));
      [rs[k], rs[m]] = [rs[m], rs[k]];
    }
  }
  const brain = createBrain(11);
  const order = sigs.map((s, k) => k).sort((a, b) => sigs[a].j - sigs[b].j);
  const view = new Map<number, boolean>();
  let d = 0;
  for (const s of sigs) {
    while (d < order.length && sigs[order[d]].j <= s.i) {
      const k = order[d++];
      learnResult(brain, pointsInputs(bars, chart, sigs[k].i, sigs[k].side), rs[k], false);
    }
    view.set(bars[s.i].time, wouldSkip(brain, pointsInputs(bars, chart, s.i, s.side)));
  }
  return view;
}

function trade(sigs: Sig[], shorts: boolean, skip: Map<number, boolean> | null, costPct: number) {
  const size = Math.min(1, 0.005 / (POINTS.lossPct / 100 + costPct / 100));
  let busy = -1;
  const taken: Sig[] = [];
  for (const s of sigs) {
    if (s.i <= busy || (s.side === -1 && !shorts) || skip?.get(bars[s.i].time)) continue;
    busy = s.j;
    taken.push(s);
  }
  return Object.entries(P).map(([name, [a, z]]) => {
    const tr = taken.filter((x) => bars[x.i].time >= a && bars[x.i].time < z);
    const eq = tr.reduce((e, x) => e * (1 + size * x.net), 1);
    const gross = tr.length ? (tr.reduce((s, x) => s + x.net, 0) / tr.length) * 100 + costPct : 0;
    return { name, ret: (eq - 1) * 100, n: tr.length, won: tr.filter((x) => x.net > 0).length, gross };
  });
}
const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`;
const show = (label: string, rows: ReturnType<typeof trade>) =>
  console.log(`  ${label.padEnd(8)} ${rows.map((r) => `${r.name}: ${pct(r.ret)} (${r.n} trades, ${r.won} won, ${r.gross >= 0 ? '+' : ''}${r.gross.toFixed(2)}%/trade before fees)`).join(' | ')}`);

for (const [cost, label] of [[0.24, 'normal fees (0.1% + 0.02% slippage each way)'], [0.17, 'BNB fees with a waiting buy order']] as const) {
  const sigs = signalsFor(cost);
  const app = appView(cost);
  const eager = eagerView(sigs);
  const placebos = [1, 2, 3].map((s) => eagerView(sigs, s));
  for (const shorts of [true, false]) {
    console.log(`\n${label}, ${shorts ? 'buys and short sells' : 'buys only'}`);
    show('all', trade(sigs, shorts, null, cost));
    show('learner', trade(sigs, shorts, app, cost));
    show('eager', trade(sigs, shorts, eager, cost));
    const pl = placebos.map((v) => trade(sigs, shorts, v, cost));
    console.log(`  placebo  ${pl[0].map((_, k) => `${pl[0][k].name}: average ${pct(pl.reduce((s, r) => s + r[k].ret, 0) / pl.length)}`).join(' | ')}`);
  }
}

// SAVE=path: the learner after reading all the candles, shipped with the app as its head start.
if (process.env.SAVE) {
  const learner = learnPoints(createPointsLearner(), bars, 0.24, chart);
  const round = (v: unknown): unknown => (typeof v === 'number' ? Number(v.toPrecision(6)) : Array.isArray(v) ? v.map(round) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x)])) : v);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.SAVE, JSON.stringify(round({ ...learner, pending: [] })) + '\n');
  console.log(`\nSaved the learner (${learner.brain.learned} results learned, up to ${new Date(learner.upTo * 1000).toISOString()}) to ${process.env.SAVE}`);
}
