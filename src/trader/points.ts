import type { Candle } from '../types';
import { createBrain, learnResult, wouldSkip, type Brain } from './brain';

/**
 * Points mode: points that build up minute by minute on the 1-minute chart.
 *
 * Each closed minute adds points: that minute's move divided by the typical 1-minute move of the
 * last day, so a steady climb adds about +1 to +2 a minute and a steady fall takes them away.
 * Old points fade a little every minute. The bot buys the minute the points reach +30 (sells
 * short at −30), and sells the minute the trade is 1% down or the points turn against it.
 *
 * Learning from mistakes: every signal (taken or not) is followed to its exit, and a small neural
 * network learns from each result once it has finished. It may skip a new signal only once the
 * signals it would have skipped have clearly lost (the same trust rule as the 4-hour trader's).
 *
 * The same code runs in the app and in scripts/points-research.ts. Tested on Binance 1-minute BTC
 * (Mar 2025 – Nov 2026): it made money before fees, but not after them on prices it wasn't tuned on.
 */

export const POINTS = {
  /** Points kept from one minute to the next. */
  decay: 0.95,
  /** Buy at +level, sell short at −level. */
  level: 30,
  /** Sell once the trade is this far down, in percent. */
  lossPct: 1,
  /** Minutes of history used for the typical 1-minute move. */
  typicalWindow: 1440,
} as const;

export const POINTS_INPUTS = [
  'Direction (buy +1, short −1)',
  'Points now',
  'Move over the last 5 minutes',
  'Move over the last 15 minutes',
  'Move over the last hour',
  'Move over the last 4 hours',
  'Move over the last day',
  'Price vs 1-hour average',
  'Price vs 4-hour average',
  'Price vs 1-day average',
  'Volatility now vs the last day',
  'Volume now vs the last day',
  'Hour of day (sine)',
  'Hour of day (cosine)',
] as const;

export interface PointsChart {
  /** Points after each closed minute. */
  points: Float64Array;
  /** Typical 1-minute move (mean absolute change) over the window, as a fraction. */
  typical: Float64Array;
  typical60: Float64Array;
  e60: Float64Array;
  e240: Float64Array;
  e1440: Float64Array;
  vol15: Float64Array;
  vol1440: Float64Array;
}

function emaOf(close: number[], span: number): Float64Array {
  const out = new Float64Array(close.length);
  const k = 2 / (span + 1);
  for (let i = 0; i < close.length; i++) out[i] = i === 0 ? close[0] : close[i] * k + out[i - 1] * (1 - k);
  return out;
}

/** Rolling mean over up to `n` values ending at each index (fewer at the start). */
function rollingMean(v: ArrayLike<number>, n: number): Float64Array {
  const out = new Float64Array(v.length);
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    sum += v[i];
    if (i >= n) sum -= v[i - n];
    out[i] = sum / Math.min(i + 1, n);
  }
  return out;
}

/** Reads the chart once; every value uses only candles up to that point. */
export function readPoints(bars: Candle[]): PointsChart {
  const n = bars.length;
  const close = bars.map((b) => b.close);
  const absMove = new Float64Array(n);
  for (let i = 1; i < n; i++) absMove[i] = Math.abs(close[i] / close[i - 1] - 1);
  const typical = rollingMean(absMove, POINTS.typicalWindow);
  const typical60 = rollingMean(absMove, 60);
  const points = new Float64Array(n);
  let s = 0;
  for (let i = 1; i < n; i++) {
    const typ = typical[i] > 0 ? typical[i] : 1e-4;
    s = s * POINTS.decay + (close[i] / close[i - 1] - 1) / typ;
    points[i] = s;
  }
  const volume = bars.map((b) => b.volume);
  return {
    points,
    typical,
    typical60,
    e60: emaOf(close, 60),
    e240: emaOf(close, 240),
    e1440: emaOf(close, 1440),
    vol15: rollingMean(volume, 15),
    vol1440: rollingMean(volume, 1440),
  };
}

/** Minutes of history needed before the points mean anything. */
export const POINTS_WARMUP = 120;

/** +1 when the points cross up through +level at minute i, −1 when they cross down through −level, else 0. */
export function pointsSignal(c: PointsChart, i: number): 1 | -1 | 0 {
  if (i < POINTS_WARMUP) return 0;
  const now = c.points[i];
  const before = c.points[i - 1];
  if (now >= POINTS.level && before < POINTS.level) return 1;
  if (now <= -POINTS.level && before > -POINTS.level) return -1;
  return 0;
}

/** True when the points have turned against a trade on this side. */
export const pointsTurned = (c: PointsChart, i: number, side: 1 | -1) => c.points[i] * side < 0;

/**
 * Follows a signal at minute i to its exit: the 1% loss limit (checked on each minute's low or
 * high) or the points turning (at that minute's close). Null while it hasn't finished.
 * `net` is the return after costs; `r` is the result in units of the risk taken.
 */
export function pointsOutcome(bars: Candle[], c: PointsChart, i: number, side: 1 | -1, costPct: number): { j: number; net: number; r: number } | null {
  const entry = bars[i].close;
  const stop = entry * (1 - (side * POINTS.lossPct) / 100);
  const cost = costPct / 100;
  for (let j = i + 1; j < bars.length; j++) {
    let px = NaN;
    if (side === 1 ? bars[j].low <= stop : bars[j].high >= stop) px = stop;
    else if (pointsTurned(c, j, side)) px = bars[j].close;
    if (Number.isFinite(px)) {
      const net = (side * (px - entry)) / entry - cost;
      return { j, net, r: net / (POINTS.lossPct / 100 + cost) };
    }
  }
  return null;
}

const clip = (v: number, lim = 4) => (Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0);

/** The learner's 14 inputs for a signal at minute i. */
export function pointsInputs(bars: Candle[], c: PointsChart, i: number, side: 1 | -1): number[] {
  const px = bars[i].close;
  const typ = c.typical[i] > 0 ? c.typical[i] : 1e-4;
  const move = (k: number) => (i - k >= 0 ? clip(((px / bars[i - k].close - 1) / (typ * Math.sqrt(k))) * side) : 0);
  const vsAverage = (e: Float64Array, minutes: number) => clip(((px / e[i] - 1) / (typ * Math.sqrt(minutes))) * side);
  const hour = ((((bars[i].time + 60) % 86_400) + 86_400) % 86_400) / 86_400 * 2 * Math.PI;
  return [
    side,
    clip((c.points[i] / POINTS.level) * side),
    move(5),
    move(15),
    move(60),
    move(240),
    move(1440),
    vsAverage(c.e60, 60),
    vsAverage(c.e240, 240),
    vsAverage(c.e1440, 1440),
    clip(Math.log((c.typical60[i] || typ) / typ), 2),
    clip(Math.log((c.vol15[i] + 1e-9) / (c.vol1440[i] + 1e-9)), 3),
    Math.sin(hour),
    Math.cos(hour),
  ];
}

/** A signal the learner has seen but not yet learned from: its result isn't known yet. */
export interface PendingSignal {
  /** Unix seconds: the minute the signal appeared (its candle's open time). */
  time: number;
  side: 1 | -1;
  x: number[];
  /** What the learner said when the signal appeared. */
  skip: boolean;
}

/** What the points learner knows, saved between visits. */
export interface PointsLearner {
  brain: Brain;
  /** Unix seconds: the last closed minute already read. */
  upTo: number;
  pending: PendingSignal[];
  /** Signals seen and how many of them would have been taken. */
  seen: number;
}

export function createPointsLearner(): PointsLearner {
  return { brain: createBrain(11), upTo: 0, pending: [], seen: 0 };
}

/**
 * Reads the closed 1-minute candles (oldest first) forward from where the learner stopped. In time
 * order, it learns each result as soon as it has finished, and records its view of each new signal
 * with only the results known at that moment, so its trust record is honest. Returns a new learner.
 */
export function learnPoints(prev: PointsLearner, bars: Candle[], costPct: number, chart = readPoints(bars)): PointsLearner {
  if (bars.length < POINTS_WARMUP + 2) return prev;
  const learner: PointsLearner = { brain: structuredClone(prev.brain), upTo: prev.upTo, pending: [...prev.pending], seen: prev.seen };
  const index = new Map<number, number>();
  bars.forEach((b, k) => index.set(b.time, k));
  // Signals still waiting for their result, plus the new ones since last time.
  const open: (PendingSignal & { i: number })[] = [];
  for (const p of learner.pending) {
    const i = index.get(p.time);
    if (i !== undefined) open.push({ ...p, i }); // signals older than these candles are dropped
  }
  const start = Math.max(POINTS_WARMUP, bars.findIndex((b) => b.time > learner.upTo));
  if (start < 0 || bars[bars.length - 1].time <= learner.upTo) return learner;
  const results = new Map<number, { j: number; r: number } | null>();
  const resultOf = (p: { i: number; side: 1 | -1; time: number }) => {
    if (!results.has(p.time)) results.set(p.time, pointsOutcome(bars, chart, p.i, p.side, costPct));
    return results.get(p.time)!;
  };
  const learnFinished = (until: number) => {
    // Learn, in the order they finished, every open signal whose exit came at or before `until`.
    const done = open
      .map((p) => ({ p, out: resultOf(p) }))
      .filter((d): d is { p: (typeof open)[number]; out: { j: number; r: number } } => d.out !== null && d.out.j <= until)
      .sort((a, b) => a.out.j - b.out.j);
    for (const d of done) {
      learnResult(learner.brain, d.p.x, d.out.r, d.p.skip);
      open.splice(open.indexOf(d.p), 1);
    }
  };
  for (let i = start; i < bars.length; i++) {
    const side = pointsSignal(chart, i);
    if (!side) continue;
    learnFinished(i);
    const x = pointsInputs(bars, chart, i, side);
    open.push({ time: bars[i].time, side, x, skip: wouldSkip(learner.brain, x), i });
    learner.seen++;
  }
  learnFinished(bars.length - 1);
  learner.pending = open.map(({ time, side, x, skip }) => ({ time, side, x, skip })).slice(-200);
  learner.upTo = bars[bars.length - 1].time;
  return learner;
}
