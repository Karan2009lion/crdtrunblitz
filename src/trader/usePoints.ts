import { create } from 'zustand';
import type { Candle } from '../types';
import { fetchBinanceKlines } from '../market/history';
import { useStore } from '../store/useStore';
import { createPointsLearner, learnPoints, readPoints, type PointsChart, type PointsLearner } from './points';
import headStart from './pointsHeadStart.json';

/**
 * Points mode's candles and learner. The live feed keeps only the last 1,000 minutes, and the
 * points need a day of history, so older minutes are downloaded when the mode starts and after
 * time away (up to 60 days back, so the learner also catches up on the signals it missed).
 * The learner starts from what it learned on Jan 2025 – Nov 2026 (scripts/points-research.ts)
 * and is saved with the app, so it keeps improving from one visit to the next.
 */

const MAX_BACK_DAYS = 60;
/** Minutes kept in memory once the learner has caught up: enough for the day-long averages. */
const KEEP = 3000;

interface PointsState {
  status: 'idle' | 'loading' | 'ready' | 'offline';
}
export const usePoints = create<PointsState>(() => ({ status: 'idle' }));

let older: Candle[] = [];
let loading: Promise<void> | null = null;

/** The learner as saved, or its head start the first time. */
export function currentLearner(): PointsLearner {
  return useStore.getState().pointsLearner ?? { ...createPointsLearner(), ...(headStart as unknown as PointsLearner) };
}

/** Downloads the minutes the learner and the points need, if the live feed doesn't cover them. */
function ensureHistory(firstLive: number) {
  const nowSec = Math.floor(Date.now() / 1000);
  const want = Math.max(currentLearner().upTo - 1500 * 60, nowSec - MAX_BACK_DAYS * 86_400, 0);
  const have = older.length ? older[0].time : firstLive;
  if (loading || have <= want + 1500 * 60) return;
  usePoints.setState({ status: 'loading' });
  loading = fetchBinanceKlines('BTCUSDT', '1m', want, firstLive)
    .then((bars) => {
      older = bars.filter((b) => b.time < firstLive);
      usePoints.setState({ status: 'ready' });
    })
    .catch(() => void usePoints.setState({ status: 'offline' }))
    .finally(() => void (loading = null));
}

/** Closed 1-minute candles for the points: the downloaded history followed by the live ones. */
export function pointsBars(closedLive: Candle[]): Candle[] {
  const first = closedLive[0]?.time ?? Infinity;
  if (closedLive.length) ensureHistory(first);
  const before = older.filter((b) => b.time < first);
  return before.length ? [...before, ...closedLive] : closedLive;
}

/**
 * Reads the points on the closed candles and lets the learner catch up to the last of them.
 * Saves the learner, trims the history it no longer needs, and returns the chart for deciding.
 */
export function stepPoints(bars: Candle[], costPct: number): { chart: PointsChart; learner: PointsLearner } {
  const chart = readPoints(bars);
  // While older minutes are downloading, wait: learning now would skip the signals in between.
  if (loading) return { chart, learner: currentLearner() };
  const learner = learnPoints(currentLearner(), bars, costPct, chart);
  if (learner !== useStore.getState().pointsLearner) useStore.setState({ pointsLearner: learner });
  if (!loading && older.length > KEEP) older = older.slice(-KEEP);
  if (usePoints.getState().status !== 'ready' && !loading) usePoints.setState({ status: 'ready' });
  return { chart, learner };
}
