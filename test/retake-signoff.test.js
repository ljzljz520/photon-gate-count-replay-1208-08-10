// Sign-off state machine: after any number of mixed approve/reject rounds the
// dispatched execution list must equal exactly the final per-item decisions,
// and human locks must always be present. Also covers the columnar/worker
// aggregation path against the serial reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateVolumes,
  buildLedger,
  buildPlan,
  SignoffSession,
  RetakeError,
  aggregateColumns,
  combineColumnar,
  ledgerFromColumnar,
  volumeColumns,
} from '../src/retake.js';
import {
  smallNight,
  sliceIntoVolumes,
  benchmarkSpec,
  benchmarkCells,
  benchColumns,
  fillBenchmarkColumns,
} from '../src/retake-fixtures.js';

function planFromSmallNight() {
  const { targets, slots, locks, flat } = smallNight();
  const idx = new Map(targets.map((t) => [t.id, t]));
  const ledger = buildLedger(targets, aggregateVolumes(sliceIntoVolumes(flat, [6, 10]), idx));
  return { plan: buildPlan(targets, ledger, slots, locks), targets, ledger, slots, locks };
}

test('six mixed approve/reject rounds dispatch exactly the final signed-off version', () => {
  const { plan } = planFromSmallNight();
  const allocatable = plan.entries.filter((e) => e.allocation && !e.allocation.locked).map((e) => e.targetId);
  assert.ok(allocatable.length >= 3, 'fixture needs several allocatable candidates');
  const [a, b, c] = allocatable;
  const session = new SignoffSession(plan);

  const rounds = [
    [[a, 'approved'], [b, 'approved'], [c, 'rejected']],
    [[a, 'rejected'], [c, 'approved']],
    [[b, 'rejected'], [a, 'approved']],
    [[c, 'rejected'], [b, 'approved'], [a, 'rejected']],
    [[c, 'approved'], [a, 'approved']],
    [[b, 'rejected'], [c, 'approved'], [a, 'rejected']],
  ];
  for (const r of rounds) for (const [id, decision] of r) session.decide(id, decision);

  const finalApproved = new Map();
  for (const r of rounds) for (const [id, decision] of r) finalApproved.set(id, decision);
  const expected = new Set([...finalApproved].filter(([, d]) => d === 'approved').map(([id]) => id));

  const issued = session.dispatch();
  const issuedTargets = new Set(issued.map((x) => x.targetId));

  // Every final approval is present; nothing rejected or undecided leaks out.
  for (const id of expected) assert.ok(issuedTargets.has(id), `${id} approved but missing`);
  for (const id of finalApproved.keys()) {
    if (finalApproved.get(id) === 'rejected') assert.ok(!issuedTargets.has(id), `${id} rejected but issued`);
  }
  // Locks are always issued regardless of decisions.
  for (const lk of plan.locks) assert.ok(issuedTargets.has(lk.targetId), `lock ${lk.targetId} missing`);

  // Re-derive independently from the final decision map as the strict equality
  // the requirement calls for.
  const expectedDispatch = plan.entries
    .filter((e) => e.allocation && (e.allocation.locked || finalApproved.get(e.targetId) === 'approved'))
    .map((e) => ({
      targetId: e.targetId,
      slotId: e.allocation.slotId,
      stationId: e.allocation.stationId,
      startSec: e.allocation.startSec,
      endSec: e.allocation.endSec,
      locked: e.allocation.locked,
    }))
    .sort((x, y) => x.stationId.localeCompare(y.stationId) || x.startSec - y.startSec || x.targetId.localeCompare(y.targetId));
  assert.deepEqual(issued, expectedDispatch);
});

test('dispatch is stable when the same decisions are replayed in a different order', () => {
  const { plan } = planFromSmallNight();
  const ids = plan.entries.filter((e) => e.allocation && !e.allocation.locked).map((e) => e.targetId);
  const s1 = new SignoffSession(plan);
  const s2 = new SignoffSession(plan);
  ids.forEach((id, i) => s1.decide(id, i % 2 ? 'rejected' : 'approved'));
  [...ids].reverse().forEach((id, i) => s2.decide(id, (ids.length - 1 - i) % 2 ? 'rejected' : 'approved'));
  assert.deepEqual(s1.dispatch(), s2.dispatch());
});

test('signing off an unallocated candidate or an unknown target is refused', () => {
  const { targets, slots, locks, flat } = smallNight();
  const idx = new Map(targets.map((t) => [t.id, t]));
  // One tiny slot pool so some candidates cannot be seated.
  const tightSlots = slots.slice(0, 1);
  const ledger = buildLedger(targets, aggregateVolumes([{ rows: flat }], idx));
  const plan = buildPlan(targets, ledger, tightSlots, []);
  const session = new SignoffSession(plan);
  const unseated = plan.entries.find((e) => e.allocation == null);
  if (unseated) assert.throws(() => session.decide(unseated.targetId, 'approved'), RetakeError);
  assert.throws(() => session.decide('GHOST', 'approved'), RetakeError);
  assert.throws(() => session.decide(plan.entries[0].targetId, 'maybe'), RetakeError);
});

test('replan preserves prior decisions and a decision dropped for loss of slot is removed', () => {
  const first = planFromSmallNight();
  const session = new SignoffSession(first.plan);
  const id = first.plan.entries.find((e) => e.allocation && !e.allocation.locked).targetId;
  session.decide(id, 'approved');
  assert.ok(session.dispatch().some((x) => x.targetId === id));

  // A new plan with only the locked slots available: the approved target loses
  // its allocation, so its carried-over decision must be dropped.
  const { targets, ledger, locks } = first;
  const lockSlots = first.plan.locks.map((lk) => {
    const entry = first.plan.entries.find((e) => e.targetId === lk.targetId);
    const a = entry.allocation;
    return { id: a.slotId, stationId: a.stationId, startSec: a.startSec, endSec: a.endSec };
  });
  const replanned = buildPlan(targets, ledger, lockSlots, locks);
  session.replan(replanned);
  assert.equal(session.decisions.get(id), undefined);
  assert.ok(session.dispatch().every((x) => x.locked));
});

test('columnar worker shards combine to exactly the serial aggregation', () => {
  const spec = benchmarkSpec({ rows: 5000, targets: 12, deficient: 6 });
  const { cells, ranges } = benchmarkCells(spec, 4);

  // Serial reference.
  const full = benchColumns(spec.rows);
  fillBenchmarkColumns(full, spec, cells, 0, spec.rows);
  const serial = aggregateColumns(full, spec.targets, 0, spec.rows);

  // Four shards, as the benchmark workers would produce.
  const partials = ranges.map(([lo, hi]) => {
    const cols = benchColumns(hi - lo);
    fillBenchmarkColumns(cols, spec, cells, lo, hi);
    return aggregateColumns(cols, spec.targets, 0, hi - lo);
  });
  const combined = combineColumnar(partials, spec.targets);

  for (let m = 0; m < spec.targets.length; m++) {
    assert.equal(combined.rows[m], serial.rows[m]);
    // Shards sum in a different order than the serial pass; compare within
    // floating-point round-off, not strict bit equality.
    assert.ok(Math.abs(combined.exp[m] - serial.exp[m]) <= 1e-12 * Math.max(1, serial.exp[m]));
    assert.ok(Math.abs(combined.counts[m] - serial.counts[m]) <= 1e-12 * Math.max(1, serial.counts[m]));
    assert.ok(Math.abs(combined.varSum[m] - serial.varSum[m]) <= 1e-12 * Math.max(1, serial.varSum[m]));
  }

  // Ledger built from shards matches the object-volume path on the same rows.
  const ledgerShard = ledgerFromColumnar(spec.targets, combined, partials);
  const rows = [];
  for (let i = 0; i < spec.rows; i++) {
    const code = full.targetCode[i];
    rows.push({ targetId: spec.targets[code].id, dtSec: full.dt[i], refCounts: full.ref[i], stampedSec: full.stamp[i] });
  }
  const ledgerRows = buildLedger(
    spec.targets,
    aggregateVolumes([{ rows }], new Map(spec.targets.map((t) => [t.id, t]))),
  );
  for (const t of spec.targets) {
    const a = ledgerShard.get(t.id);
    const b = ledgerRows.get(t.id);
    assert.ok(Math.abs(a.effExp - b.effExp) <= 1e-12 * Math.max(1, b.effExp));
    assert.ok(Math.abs(a.counts - b.counts) <= 1e-9);
    assert.equal(a.deficient, b.deficient);
  }
});

test('volumeColumns rejects malformed input', () => {
  assert.throws(() => volumeColumns([{ dtSec: 1, refCounts: 1 }]));
  assert.throws(() => volumeColumns([{ targetId: 'X', dtSec: 0, refCounts: 1 }]));
  assert.throws(() => volumeColumns([{ targetId: 'X', dtSec: 1, refCounts: NaN }]));
});
