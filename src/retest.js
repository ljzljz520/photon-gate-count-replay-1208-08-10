// Two-round retest state machine.
//
// Round one reviews the record as acquired: gates with enough real-window
// exposure are decided; gates with negligible or clipped exposure are left
// "pending_retest" instead of being silently dropped. Between rounds only the
// affected gates are refreshed with a real supplemental flash; every other
// gate keeps its previous report verbatim. The release list is then
// recomputed against the same calibrated whole-band ledger.

import { review } from './review.js';
import { sameSet } from './review.js';

export function freshLedger(rec) {
  return rec.calibration ?? null;
}

// Round one: decide what can be decided, hold the rest for retest.
export function roundOne(rec, segment) {
  const r = review({ rec, segment, calibration: freshLedger(rec) });
  return {
    round: 1,
    segment,
    ledger: r.ledger,
    reports: r.reports,
    release: r.release,
    pending: r.pending,
    decided: r.reports.filter((x) => x.status !== 'pending_retest').map((x) => x.id),
  };
}

// Round two: plug in supplemental exposures for the pending gates only.
// `updated` supplies the refreshed acquisition (same gate ids, new windows /
// samples carrying the supplemental flash). Unaffected gates are copied
// through unchanged so their decisions and evidence stay byte-identical.
export function roundTwo(round1Result, updatedRec, segment) {
  const fresh = review({ rec: updatedRec, segment, calibration: freshLedger(updatedRec) });
  const prev = new Map(round1Result.reports.map((r) => [r.id, r]));
  const affected = new Set(round1Result.pending);

  const reports = fresh.reports.map((r) => {
    if (!affected.has(r.id)) {
      // unaffected: keep the round-one report verbatim
      return { ...prev.get(r.id), refreshed: false };
    }
    return { ...r, refreshed: true };
  });

  const release = reports.filter((r) => r.status === 'pass').map((r) => r.id);
  const pending = reports.filter((r) => r.status === 'pending_retest').map((r) => r.id);
  const newlyReleased = reports.filter((r) => r.refreshed && r.status === 'pass').map((r) => r.id);
  const stillPending = reports.filter((r) => r.refreshed && r.status === 'pending_retest').map((r) => r.id);
  const failed = reports.filter((r) => r.refreshed && r.status === 'fail').map((r) => r.id);
  const unaffectedStable = reports.every((r) => {
    if (!r.refreshed) {
      const p = prev.get(r.id);
      return p && p.status === r.status && Math.abs(p.rateA - r.rateA) <= 1e-12;
    }
    return true;
  });

  return {
    round: 2,
    segment,
    ledger: fresh.ledger,
    reports,
    release,
    pending,
    affected: [...affected],
    newlyReleased,
    stillPending,
    failed,
    unaffectedStable,
  };
}

export function assertOnlyAffectedChanged(round1Result, round2Result) {
  const before = new Set(round1Result.pending);
  const changed = [];
  for (const r of round2Result.reports) {
    if (r.refreshed) changed.push(r.id);
  }
  for (const id of changed) if (!before.has(id)) throw new Error(`unexpected refresh of ${id}`);
  return true;
}

export { sameSet };
