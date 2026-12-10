// Tests for the retake planning assistant core: candidate selection, evidence
// width, dark controls, human locks and conflict-free slot assignment.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateVolumes,
  buildLedger,
  buildPlan,
  quarantineStale,
  planRetake,
  RetakeError,
} from '../src/retake.js';
import { smallNight, smallNightVolumes, sliceIntoVolumes } from '../src/retake-fixtures.js';

function run(volumes) {
  const { targets, slots, locks } = smallNight();
  const aggregated = aggregateVolumes(volumes, new Map(targets.map((t) => [t.id, t])));
  const ledger = buildLedger(targets, aggregated);
  const plan = buildPlan(targets, ledger, slots, locks);
  return { targets, slots, locks, ledger, plan };
}

test('under-exposed flash targets become candidates; saturated flashes do not', () => {
  const { flat } = smallNight();
  const [vol] = sliceIntoVolumes(flat, [flat.length]);
  const { plan, ledger } = run([vol]);

  assert.ok(plan.ranked.includes('T1'));
  assert.ok(plan.ranked.includes('T2'));
  assert.ok(plan.ranked.includes('T3'));
  assert.ok(!plan.ranked.includes('T4'), 'T4 has enough exposure and is not locked');

  const t4 = ledger.get('T4');
  assert.equal(t4.deficient, false);
  assert.equal(t4.needExp, 0);
  for (const id of ['T1', 'T2', 'T3']) {
    assert.equal(ledger.get(id).deficient, true);
    assert.ok(ledger.get(id).remainSec > 0);
  }
});

test('dark/empty controls are never scheduled for a retake', () => {
  const { flat } = smallNight();
  const [vol] = sliceIntoVolumes(flat, [flat.length]);
  const { plan, ledger } = run([vol]);
  assert.ok(!plan.ranked.includes('D1'));
  assert.ok(!plan.entries.some((e) => e.targetId === 'D1'));
  assert.equal(ledger.get('D1').kind, 'control');
});

test('each plan entry itemises existing exposure records and remaining machine time', () => {
  const { flat } = smallNight();
  const vols = sliceIntoVolumes(flat, [4, 9]);
  const { plan } = run(vols);
  const t1 = plan.entries.find((e) => e.targetId === 'T1');
  assert.ok(t1, 'T1 entry exists');
  assert.ok(t1.evidence.effExp > 0);
  assert.ok(t1.evidence.volumeExposure.length >= 1);
  assert.ok(t1.evidence.remainSec > 0);
  const [lo, hi] = t1.evidence.remainInterval;
  assert.ok(lo <= t1.evidence.remainSec && t1.evidence.remainSec <= hi);
  assert.ok(t1.allocation, 'T1 is assigned a concrete station slot');
});

test('two targets can never be released onto the same station slot', () => {
  const { flat } = smallNight();
  const [vol] = sliceIntoVolumes(flat, [flat.length]);
  const { plan } = run([vol]);
  const seated = plan.entries.filter((e) => e.allocation).map((e) => e.allocation);
  for (let i = 0; i < seated.length; i++) {
    for (let j = i + 1; j < seated.length; j++) {
      const a = seated[i];
      const b = seated[j];
      const clash = a.stationId === b.stationId && a.startSec < b.endSec && b.startSec < a.endSec;
      assert.equal(clash, false, `${a.slotId} double-booked with ${b.slotId}`);
    }
  }
  const ids = new Set(seated.map((s) => s.slotId));
  assert.equal(ids.size, seated.length, 'each slot used at most once');
});

test('all three human locks are seated and flagged locked', () => {
  const { flat, locks } = smallNight();
  const [vol] = sliceIntoVolumes(flat, [flat.length]);
  const { plan } = run([vol]);
  const locked = plan.entries.filter((e) => e.allocation?.locked);
  assert.equal(locked.length, 3);
  const byTarget = new Map(locked.map((e) => [e.targetId, e.allocation.slotId]));
  for (const lk of locks) assert.equal(byTarget.get(lk.targetId), lk.slotId);
});

test('a late-arriving stale export cannot overwrite a locked target', () => {
  const { targets, slots, locks, flat } = smallNight();
  // Stale rows: stamped before the lock moment, replayed as a late export.
  const staleRows = [
    { targetId: 'L1', dtSec: 0.5, refCounts: 999, sigmaScale: 1, stampedSec: 5 },
    { targetId: 'L1', dtSec: 0.5, refCounts: 999, sigmaScale: 1, stampedSec: 6 },
  ];
  const { volumes, quarantined } = quarantineStale([{ rows: [...flat, ...staleRows] }], locks);
  assert.equal(quarantined.length, 2);
  assert.deepEqual(quarantined.map((q) => q.targetId), ['L1', 'L1']);

  const aggregated = aggregateVolumes(volumes, new Map(targets.map((t) => [t.id, t])));
  const ledger = buildLedger(targets, aggregated);
  // Locked target's exposure is untouched by the stale rows.
  const clean = buildLedger(
    targets,
    aggregateVolumes([{ rows: flat }], new Map(targets.map((t) => [t.id, t]))),
  );
  assert.equal(ledger.get('L1').effExp, clean.get('L1').effExp);
  assert.equal(ledger.get('L1').counts, clean.get('L1').counts);

  // The lock itself survives planning on the quarantined feed.
  const plan = buildPlan(targets, ledger, slots, locks);
  const l1 = plan.entries.find((e) => e.targetId === 'L1');
  assert.ok(l1.allocation.locked);
  assert.equal(l1.allocation.slotId, 'S4');
});

test('post-lock data for a locked target is accepted; unlocked targets accept all rows', () => {
  const { targets, locks, flat } = smallNight();
  const fresh = { targetId: 'L1', dtSec: 1, refCounts: 50, sigmaScale: 1, stampedSec: 1_000_000 };
  const { volumes, quarantined } = quarantineStale([{ rows: [...flat, fresh] }], locks);
  assert.equal(quarantined.length, 0);
  const ledger = buildLedger(
    targets,
    aggregateVolumes(volumes, new Map(targets.map((t) => [t.id, t]))),
  );
  const base = buildLedger(
    targets,
    aggregateVolumes([{ rows: flat }], new Map(targets.map((t) => [t.id, t]))),
  );
  assert.ok(ledger.get('L1').effExp > base.get('L1').effExp);
});

test('planRetake convenience path returns ledger, plan and quarantine list', () => {
  const { targets, slots, locks, flat } = smallNight();
  const out = planRetake({ targets, volumes: [{ rows: flat }], slots, locks });
  assert.ok(out.plan.ranked.length >= 4);
  assert.ok(out.ledger.has('T1'));
  assert.deepEqual(out.quarantined, []);
});

test('colliding locks are rejected rather than silently double-booked', () => {
  const { targets, slots, flat } = smallNight();
  const badLocks = [
    { targetId: 'L1', slotId: 'S1', lockedAtSec: 1 },
    { targetId: 'L2', slotId: 'S1', lockedAtSec: 1 },
  ];
  const ledger = buildLedger(
    targets,
    aggregateVolumes([{ rows: flat }], new Map(targets.map((t) => [t.id, t]))),
  );
  assert.throws(() => buildPlan(targets, ledger, slots, badLocks), RetakeError);
});

test('unknown target and malformed rows are rejected at ingestion', () => {
  const { targets } = smallNight();
  const idx = new Map(targets.map((t) => [t.id, t]));
  assert.throws(() => aggregateVolumes([{ rows: [{ targetId: 'NOPE', dtSec: 1, refCounts: 1 }] }], idx), RetakeError);
  assert.throws(() => aggregateVolumes([{ rows: [{ targetId: 'T1', dtSec: -1, refCounts: 1 }] }], idx), RetakeError);
  assert.throws(() => aggregateVolumes([{ rows: [{ targetId: 'T1', dtSec: 1, refCounts: -2 }] }], idx), RetakeError);
});

test('re-slicing the same night into denser/sparser volumes keeps the plan identical', () => {
  const { flat } = smallNight();
  const { dense, sparse } = smallNightVolumes(flat);
  const a = run(dense);
  const b = run(sparse);
  assert.deepEqual(a.plan.ranked, b.plan.ranked);
  for (const id of a.ledger.keys()) {
    const ea = a.ledger.get(id);
    const eb = b.ledger.get(id);
    assert.equal(ea.effExp, eb.effExp, `${id} effExp`);
    assert.equal(ea.counts, eb.counts, `${id} counts`);
    assert.equal(ea.remainSec, eb.remainSec, `${id} remainSec`);
    assert.ok(Math.abs(ea.remainSec - eb.remainSec) <= 0.01 * Math.max(ea.requiredExp, 1e-9));
  }
  const slotOf = (p) => new Map(p.entries.filter((e) => e.allocation).map((e) => [e.targetId, e.allocation.slotId]));
  assert.deepEqual(slotOf(a.plan), slotOf(b.plan));
});
