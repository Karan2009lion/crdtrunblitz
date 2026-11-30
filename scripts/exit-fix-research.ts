/**
 * Why the 4-hour trader can hold one trade for a week, and which exits fix that without losing
 * money. Each variant is chosen on the older period only; the newer and hidden periods check it.
 * 0.5% at risk a trade, buys and shorts, 0.1% fees and 0.02% slippage.
 *
 * Findings (Binance 1-minute BTC, Jan 2025 – Nov 14, 2026):
 * - Steady (stop 2.5×, target 6× ATR) held a trade 203 hours on average (8.5 days), up to 53 days:
 *   one buy and no sale in 6 days is normal for it.
 * - Active (stop 2×, target 4×) held about 83–94 hours, traded twice as often, and made as much or
 *   more in every period (+12.4%, +2.6%, +0.7% against +9.0%, +2.6%, −0.2%). It is now the default.
 * - Time limits (48–120 h), selling when the signal flips, trailing stops and moving the stop to
 *   break-even part-way to the target (tried separately) all traded more but made less.
 *
 *   DATA=BTCUSDT.csv npx vite-node scripts/exit-fix-research.ts
 */
import { readFileSync } from 'node:fs';
import type { BotSettings, Candle } from '../src/types';
import { TRADER_SETTINGS } from '../src/store/useStore';
import { aggregate, computeSignals, lowerBound, runBacktest } from '../src/engine/backtest';

const utc = (s: string) => Date.parse(s + 'Z') / 1000;
const base: Candle[] = readFileSync(process.env.DATA!, 'utf8').split('\n').slice(1).filter(Boolean).map((l) => {
  const [time, open, high, low, close, volume] = l.split(',').map(Number);
  return { time, open, high, low, close, volume };
});
const P: Record<string, [number, number]> = {
  older: [utc('2025-03-01T00:00:00'), utc('2026-04-01T00:00:00')],
  newer: [utc('2026-04-01T00:00:00'), utc('2026-10-27T00:00:00')],
  hidden: [utc('2026-10-27T00:00:00'), base[base.length - 1].time + 60],
};
const bars = aggregate(base, 14_400);
const cache: Record<string, ReturnType<typeof computeSignals>> = {};
const sig = (s: BotSettings) => (cache[s.strategy] ??= computeSignals(s.strategy, bars, Math.max(0, lowerBound(bars, P.older[0]) - 400)));

function run(st: BotSettings, [a, z]: [number, number]) {
  const r = runBacktest({ base, start: a, end: z, timeframe: '4h', settings: st, startCash: 10_000, bars, signals: sig(st), quiet: true });
  const holds = r.trades.map((t) => (t.exitTime - t.entryTime) / 3_600_000);
  const months = (z - a) / (30 * 86400);
  return {
    ret: r.stats.returnPct, dd: r.stats.maxDrawdownPct, trades: r.stats.trades, won: r.stats.wins,
    perMonth: r.stats.trades / months, avgHold: holds.length ? holds.reduce((s, h) => s + h, 0) / holds.length : 0,
    maxHold: holds.length ? Math.max(...holds) : 0,
  };
}
const fmt = (x: ReturnType<typeof run>) =>
  `${x.ret >= 0 ? '+' : ''}${x.ret.toFixed(1)}% ${x.trades}tr(${x.perMonth.toFixed(1)}/mo) win ${x.trades ? Math.round((100 * x.won) / x.trades) : 0}% dd ${x.dd.toFixed(1)}% hold ${x.avgHold.toFixed(0)}h max ${x.maxHold.toFixed(0)}h`;

const V: [string, Partial<BotSettings>][] = [];
V.push(['NOW steady (stop 2.5, target 6)', {}]);
V.push(['active (stop 2, target 4)', { stopAtr: 2, targetAtr: 4 }]);
for (const strategy of ['macd', 'smart', 'ema'] as const)
  for (const [stopAtr, targetAtr] of [[2, 3], [2, 4], [2.5, 4], [2.5, 6], [1.5, 3], [3, 6]])
    for (const hold of [0, 48, 72, 120])
      for (const exitOnSignal of [false, true])
        for (const minConfidence of [40, 50])
          V.push([`${strategy} stop ${stopAtr} target ${targetAtr} score ${minConfidence}${hold ? ` max ${hold}h` : ''}${exitOnSignal ? ' sell-on-flip' : ''}`,
            { strategy, stopAtr, targetAtr, minConfidence, maxHoldMin: hold * 60 || undefined, exitOnSignal }]);
// Trailing stop at the ATR stop distance, no fixed target: let winners run.
for (const stopAtr of [2, 2.5, 3]) V.push([`macd trailing ${stopAtr}× no target`, { stopAtr, targetAtr: 0, trailingStop: true }]);

const rows = V.map(([label, o]) => {
  const st: BotSettings = { ...TRADER_SETTINGS, ...o };
  const older = run(st, P.older);
  return { label, st, older, score: older.ret - 0.5 * older.dd };
});
const show = (r: (typeof rows)[number]) =>
  console.log(`${r.label}\n   older ${fmt(r.older)}\n   newer ${fmt(run(r.st, P.newer))}\n   hidden ${fmt(run(r.st, P.hidden))}`);
show(rows[0]); show(rows[1]);
console.log('\nBest 12 on the older period (score = return − half the drop), at least 4 trades a month:');
rows.filter((r) => r.older.perMonth >= 4).sort((a, b) => b.score - a.score).slice(0, 12).forEach(show);
console.log('\nTrailing variants:');
rows.filter((r) => r.label.includes('trailing')).forEach(show);
