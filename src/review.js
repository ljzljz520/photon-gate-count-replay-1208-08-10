// Orchestration: take a raw record + operator segmentation, produce the gate
// ledger, per-gate reports, release list, drop measurements and tracebacks.

import { prepareRecord, gateWindows, planSegments, aggregate } from './segment.js';
import {
  calibrate,
  gateRecord,
  releaseList,
  pendingList,
  measureDrop,
  attribution,
  rangesTouched,
} from './analysis.js';

export function prepare(rec) {
  const prep = prepareRecord(rec);
  const gates = gateWindows(rec);
  return { rec, prep, gates };
}

export function review({ rec, segment, collectGateSeg = true, calibration }) {
  const { prep, gates } = prepare(rec);
  const plan = planSegments(rec.durationSec, segment);
  const agg = aggregate(prep, plan.cuts, gates, { collectGateSeg });
  const ledger = calibrate(rec, agg, gates, calibration ?? rec.calibration);
  const reports = gateRecord(rec, agg, plan.cuts, gates, ledger);
  const withMeta = reports.map((r) => {
    const gi = gates.findIndex((g) => g.id === r.id);
    return { ...r, ranges: rangesTouched(prep, gates[gi]) };
  });
  return {
    plan,
    gates,
    agg,
    ledger,
    reports: withMeta,
    release: releaseList(withMeta),
    pending: pendingList(withMeta),
  };
}

// In-plane QC: re-run under a different segmentation and compare. Because
// aggregation is additive over elementary spans, both the per-gate rates and
// the release list must agree to within `tol`.
export function compareSegmentations(rec, segA, segB, tol = 0.005) {
  const a = review({ rec, segment: segA, collectGateSeg: false });
  const b = review({ rec, segment: segB, collectGateSeg: false });
  const diffs = [];
  let worstRel = 0;
  for (let gi = 0; gi < a.gates.length; gi++) {
    const gid = a.gates[gi].id;
    const ra = a.reports[gi];
    const rb = b.reports[gi];
    const relA = ra.expFrac > 0 ? Math.abs(ra.rateA - rb.rateA) / Math.max(ra.rateA, 1e-9) : Math.abs(ra.rateA - rb.rateA);
    const relB = ra.expFrac > 0 ? Math.abs(ra.rateB - rb.rateB) / Math.max(ra.rateB, 1e-9) : Math.abs(ra.rateB - rb.rateB);
    const relExp = ra.effExp > 0 ? Math.abs(ra.effExp - rb.effExp) / ra.effExp : Math.abs(ra.effExp - rb.effExp);
    worstRel = Math.max(worstRel, relA, relB, relExp);
    diffs.push({ id: gid, relA, relB, relExp, status: ra.status, statusB: rb.status });
  }
  const releaseSame = sameSet(a.release, b.release);
  return {
    invariant: worstRel <= tol && releaseSame,
    worstRel,
    tol,
    releaseSame,
    releaseA: a.release,
    releaseB: b.release,
    diffs,
    a,
    b,
  };
}

export function sameSet(x, y) {
  if (x.length !== y.length) return false;
  const s = new Set(y);
  return x.every((v) => s.has(v));
}

export function drops(rec, segment) {
  const { prep, gates } = prepare(rec);
  const plan = planSegments(rec.durationSec, segment);
  const agg = aggregate(prep, plan.cuts, gates, { collectGateSeg: false });
  const ledger = calibrate(rec, agg, gates, rec.calibration);
  return gates.map((g, gi) => measureDrop(prep, agg, gates, gi, ledger));
}

export function attribute(rec, segment, gateId) {
  const { prep, gates } = prepare(rec);
  const plan = planSegments(rec.durationSec, segment);
  const agg = aggregate(prep, plan.cuts, gates, { collectGateSeg: true });
  const gi = gates.findIndex((g) => g.id === gateId);
  if (gi < 0) throw new Error(`no gate ${gateId}`);
  return attribution(agg, gates, gi, plan.cuts);
}
