#!/usr/bin/env node
// Retake-planner benchmark: 700,000 observations on four cores must produce
// 30 ranked retake candidates in under 900 ms, end to end.
//
// Rows are generated *inside* the workers directly into typed arrays, so there
// is no object-array allocation and no structured-clone of the raw data: only
// the small per-target aggregate columns come back. The main thread combines
// the additive partials, builds the evidence ledger and runs the planner.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { benchmarkSpec, benchmarkCells, benchColumns, fillBenchmarkColumns } from '../src/retake-fixtures.js';
import { aggregateColumns, combineColumnar, ledgerFromColumnar, buildPlan } from '../src/retake.js';

const ROWS = Number(process.env.ROWS ?? 700_000);
const WORKERS = Number(process.env.WORKERS ?? 4);
const BUDGET_MS = Number(process.env.BUDGET_MS ?? 900);

if (isMainThread) {
  const t0 = performance.now();
  const spec = benchmarkSpec({ rows: ROWS });
  const { cells, ranges } = benchmarkCells(spec, WORKERS);

  // Three human locks, on distinct stations/slots; the planner must seat these
  // before assigning anything else and never move them.
  const locks = [
    { targetId: spec.targets[0].id, slotId: 'LK1', lockedAtSec: 0 },
    { targetId: spec.targets[1].id, slotId: 'LK2', lockedAtSec: 0 },
    { targetId: spec.targets[2].id, slotId: 'LK3', lockedAtSec: 0 },
  ];
  const slots = [
    { id: 'LK1', stationId: 'STA-0', startSec: 100, endSec: 800 },
    { id: 'LK2', stationId: 'STA-1', startSec: 100, endSec: 800 },
    { id: 'LK3', stationId: 'STA-2', startSec: 100, endSec: 800 },
  ];
  // Only six stations exist: the 27 non-locked candidates cannot all be
  // seated, which exercises the conflict/no-double-booking path.
  for (let s = 0; s < 12; s++) {
    slots.push({ id: `P${String(s).padStart(2, '0')}`, stationId: `STA-${s % 6}`, startSec: 900 + s * 100, endSec: 900 + s * 100 + 90 });
  }

  const workerUrl = fileURLToPath(import.meta.url);
  const partials = await Promise.all(
    ranges.map(([lo, hi]) =>
      new Promise((resolve, reject) => {
        const w = new Worker(workerUrl, { workerData: { lo, hi, cells, spec } });
        w.once('message', resolve);
        w.once('error', reject);
        w.once('exit', (code) => code !== 0 && reject(new Error(`worker exited ${code}`)));
      }),
    ),
  );
  const tWorkers = performance.now();

  const combined = combineColumnar(partials, spec.targets);
  const ledger = ledgerFromColumnar(spec.targets, combined, partials);
  const plan = buildPlan(spec.targets, ledger, slots, locks);
  const tEnd = performance.now();

  const totalRows = combined.rows.reduce((a, b) => a + b, 0);
  const flashCount = spec.targets.filter((t) => t.kind === 'flash').length;
  const result = {
    rows: ROWS,
    workers: WORKERS,
    rowsProcessed: totalRows,
    flashTargets: flashCount,
    controls: spec.targets.length - flashCount,
    candidates: plan.ranked.length,
    lockedSeated: plan.entries.filter((e) => e.allocation?.locked).length,
    doubleBooked: countDoubleBookings(plan),
    ms: {
      workers: +(tWorkers - t0).toFixed(2),
      plan: +(tEnd - tWorkers).toFixed(2),
      total: +(tEnd - t0).toFixed(2),
    },
    topFive: plan.ranked.slice(0, 5),
  };
  console.log(JSON.stringify(result, null, 2));

  const failures = [];
  if (tEnd - t0 >= BUDGET_MS) failures.push(`total ${(tEnd - t0).toFixed(1)}ms >= ${BUDGET_MS}ms budget`);
  if (plan.ranked.length !== 30) failures.push(`expected 30 candidates, got ${plan.ranked.length}`);
  if (result.lockedSeated !== 3) failures.push('three locks must be seated');
  if (result.doubleBooked !== 0) failures.push('station slot double-booking detected');
  if (totalRows !== ROWS) failures.push('row count mismatch');
  if (failures.length) {
    for (const f of failures) console.error(`BENCH FAIL: ${f}`);
    process.exit(1);
  }
} else {
  const { lo, hi, cells, spec } = workerData;
  const cap = hi - lo;
  const cols = benchColumns(cap);
  fillBenchmarkColumns(cols, spec, cells, lo, hi);
  const partial = aggregateColumns(cols, spec.targets, 0, cap);
  parentPort.postMessage(partial);
}

function countDoubleBookings(plan) {
  const seated = plan.entries.filter((e) => e.allocation).map((e) => e.allocation);
  let bad = 0;
  for (let i = 0; i < seated.length; i++) {
    for (let j = i + 1; j < seated.length; j++) {
      const a = seated[i];
      const b = seated[j];
      if (a.stationId === b.stationId && a.startSec < b.endSec && b.startSec < a.endSec) bad++;
    }
  }
  return bad;
}
