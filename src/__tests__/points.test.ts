import { describe, expect, it } from 'vitest';
import type { Candle } from '../types';
import { POINTS, createPointsLearner, learnPoints, pointsOutcome, pointsSignal, readPoints } from '../trader/points';
import { checkControls, DEFAULT_CONTROLS } from '../store/useStore';

/** Minutes from a list of per-minute moves (fractions), with a small high/low range. */
function minutes(moves: number[], start = 60_000): Candle[] {
  let px = start;
  return moves.map((m, k) => {
    const open = px;
    px = px * (1 + m);
    return { time: 1_700_000_000 + k * 60, open, high: Math.max(open, px) * 1.0001, low: Math.min(open, px) * 0.9999, close: px, volume: 1 };
  });
}

/** A seeded random walk with occasional steady runs, so signals of both kinds appear. */
function walk(n: number, seed = 3): number[] {
  let s = seed;
  const rand = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5;
  const out: number[] = [];
  let drift = 0;
  for (let k = 0; k < n; k++) {
    if (k % 200 === 0) drift = (rand() > 0 ? 1 : -1) * (rand() > 0.2 ? 0.0006 : 0);
    out.push(drift + rand() * 0.001);
  }
  return out;
}

describe('points', () => {
  it('build up on a steady climb and signal a buy once, the minute they reach +30', () => {
    const bars = minutes([...walk(300), ...new Array(60).fill(0.0008)]);
    const c = readPoints(bars);
    const buys = bars.map((_, i) => pointsSignal(c, i)).flatMap((s, i) => (s === 1 && i >= 300 ? [i] : []));
    expect(buys.length).toBe(1);
    expect(c.points[buys[0]]).toBeGreaterThanOrEqual(POINTS.level);
    expect(c.points[buys[0] - 1]).toBeLessThan(POINTS.level);
  });

  it('sells at the 1% stop, or when the points turn', () => {
    const flat = walk(300);
    // Up, then a crash that falls through the stop (1% under the buy) within one minute.
    const drop = minutes([...flat, ...new Array(40).fill(0.0008), -0.06]);
    const c1 = readPoints(drop);
    const i1 = drop.findIndex((_, i) => i >= 300 && pointsSignal(c1, i) === 1);
    const o1 = pointsOutcome(drop, c1, i1, 1, 0.24)!;
    expect(o1.j).toBe(drop.length - 1);
    expect(o1.net).toBeCloseTo(-0.01 - 0.0024, 6);
    expect(o1.r).toBeCloseTo(-1, 6);
    // Up, then a slow fade: sold when the points go negative, at that minute's close.
    const fade = minutes([...flat, ...new Array(40).fill(0.0008), ...new Array(30).fill(-0.0003)]);
    const c2 = readPoints(fade);
    const i2 = fade.findIndex((_, i) => i >= 300 && pointsSignal(c2, i) === 1);
    const o2 = pointsOutcome(fade, c2, i2, 1, 0.24)!;
    expect(c2.points[o2.j]).toBeLessThan(0);
    expect(c2.points[o2.j - 1]).toBeGreaterThanOrEqual(0);
    // Not finished yet: no result.
    expect(pointsOutcome(fade.slice(0, i2 + 3), readPoints(fade.slice(0, i2 + 3)), i2, 1, 0.24)).toBeNull();
  });

  it('learning day by day gives the same learner as reading everything at once', () => {
    const bars = minutes(walk(20_000));
    const once = learnPoints(createPointsLearner(), bars, 0.24);
    let daily = createPointsLearner();
    for (let end = 3000; end < bars.length + 1440; end += 1440) daily = learnPoints(daily, bars.slice(Math.max(0, end - 3000), Math.min(end, bars.length)), 0.24);
    expect(once.seen).toBeGreaterThan(20);
    expect(daily.brain.learned).toBe(once.brain.learned);
    expect(daily.brain.skippedN).toBe(once.brain.skippedN);
  });

  it('judges each signal without seeing the future', () => {
    const bars = minutes(walk(20_000, 9));
    const full = learnPoints(createPointsLearner(), bars, 0.24);
    const cut = bars.length - 500;
    const part = learnPoints(createPointsLearner(), bars.slice(0, cut), 0.24);
    // The view of every signal still waiting at the cut is what the full run recorded for it.
    const later = learnPoints(part, bars, 0.24);
    expect(later.brain.learned).toBe(full.brain.learned);
    expect(later.seen).toBe(full.seen);
    // And the saved learner doesn't change when nothing new has closed.
    expect(learnPoints(full, bars, 0.24)).toEqual(full);
  });

  it('is for paper money only', () => {
    const points = { ...DEFAULT_CONTROLS, strategy: 'points' as const };
    expect(checkControls(points, 'paper')).toBeNull();
    expect(checkControls({ ...points, maxSpend: 100 }, 'live')).toMatch(/paper money only/);
  });
});
