#!/usr/bin/env node
// Partition-invariance check at scale: the identical 700k typed columns are
// generated exactly once, then aggregated whole and re-aggregated over several
// uneven row-range cuts. The candidate ranking must be identical and the
// remaining-machine-time figures must agree within 1% of each target's
// required evidence width.

import { benchmarkSpec, benchmarkCells, benchColumns, fillBenchmarkColumns } from '../src/retake-fixtures.js';
import { aggregateColumns, combineColumnar, ledgerFromColumnar, buildPlan } from '../src/retake.js';

const ROWS = Number(process.env.ROWS ?? 700_000);
const spec = benchmarkSpec({ rows: ROWS });
const { cells } = benchmarkCells(spec, 1);

// One generation, one set of columns for the whole night.
const cols = benchColumns(spec.rows);
fillBenchmarkColumns(cols, spec, cells, 0, spec.rows);

function ledgerOverRanges(ranges) {
  const partials = ranges.map(([lo, hi]) => aggregateColumns(cols, spec.targets, lo, hi));
  const combined = combineColumnar(partials, spec.targets);
  return ledgerFromColumnar(spec.targets, combined, partials);
}

function rangesFor(lengths) {
  const out = [];
  let ptr = 0;
  let k = 0;
  while (ptr < spec.rows) {
    const hi = Math.min(spec.rows, ptr + lengths[k % lengths.length]);
    out.push([ptr, hi]);
    ptr = hi;
    k++;
  }
  return out;
}

const slots = [];
for (let s = 0; s < 40; s++) {
  slots.push({ id: `P${s}`, stationId: `STA-${s % 10}`, startSec: s * 100, endSec: s * 100 + 90 });
}

const baseLedger = ledgerOverRanges([[0, spec.rows]]);
const basePlan = buildPlan(spec.targets, baseLedger, slots, []);

const cuts = [
  [1000, 777, 13, 50_000],
  [1, 2, 3, 5, 8],
  [250_000, 17, 9001],
];

let worst = 0;
let rankingIdentical = true;
for (const lengths of cuts) {
  const ledger = ledgerOverRanges(rangesFor(lengths));
  const plan = buildPlan(spec.targets, ledger, slots, []);
  if (JSON.stringify(plan.ranked) !== JSON.stringify(basePlan.ranked)) rankingIdentical = false;
  for (const t of spec.targets) {
    const ea = baseLedger.get(t.id);
    const eb = ledger.get(t.id);
    const drift = Math.abs(ea.remainSec - eb.remainSec) / Math.max(ea.requiredExp, 1e-9);
    worst = Math.max(worst, drift);
  }
}

console.log(JSON.stringify({
  rows: ROWS,
  cutsTried: cuts.length,
  rankingIdentical,
  worstRemainDriftFrac: +worst.toExponential(3),
  toleranceFrac: 0.01,
  candidates: basePlan.ranked.length,
}, null, 2));

if (!rankingIdentical || worst > 0.01) {
  console.error('INVARIANCE FAIL');
  process.exit(1);
}
