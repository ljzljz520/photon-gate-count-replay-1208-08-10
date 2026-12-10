// Gate-level analysis: calibrated whole-band ledger, partition-invariant QC,
// brightness-drop measurement with traceback, exposure attribution and the
// two-round retest state machine.

import { gateWindows } from './segment.js';

export const PASS_TOL = 0.005;          // 0.5% invariance / release tolerance
export const CONTROL_MAX_FRAC = 0.02;   // controls must stay below 2% of ledger
export const MIN_EXP_SEC = 0.6;         // below this, a gate is pending retest
export const MIN_WINDOW_FRAC = 0.5;     // or below half its nominal window
export const DROP_TOL = 0.02;           // 2% error budget on measured drop
export const HOT_FACTOR = 1.5;          // per-segment rate above 1.5x median = hot
export const SHORT_DT = 0.1;            // "short" segment threshold, seconds

function rateOf(normalised, exp) {
  return exp > 0 ? normalised / exp : NaN;
}

// Exposure-weighted median is robust: a single dimmed gate cannot drag the
// calibrated whole-band ledger down (the dimmed gate becomes the outlier).
function weightedMedian(values, weights) {
  const order = values.map((v, i) => ({ v, w: weights[i] })).filter((x) => x.v > 0).sort((a, b) => a.v - b.v);
  const total = order.reduce((a, x) => a + x.w, 0);
  if (!(total > 0)) return NaN;
  let acc = 0;
  for (const x of order) {
    acc += x.w;
    if (acc >= total / 2) return x.v;
  }
  return order[order.length - 1].v;
}

// Build the calibrated whole-band count ledger by pooling flash gate rates via
// an exposure-weighted median. Controls (dark) are excluded so the reference
// reflects the real illumination, not the empty stretches of the hour. An
// explicit `calibration` overrides the derived value (the "calibrated ledger"
// may be supplied by the band's masking standard).
export function calibrate(rec, agg, gates, calibration) {
  const ratesA = [];
  const ratesB = [];
  const weights = [];
  for (let gi = 0; gi < gates.length; gi++) {
    if (gates[gi].kind !== 'flash') continue;
    const exp = agg.gateExp[gi];
    if (!(exp > 0)) continue;
    ratesA.push(agg.gateRefA[gi] / exp);
    ratesB.push(agg.gateRefB[gi] / exp);
    weights.push(exp);
  }
  if (ratesA.length === 0) throw new Error('cannot calibrate: no flash exposure in record');
  const refRateA = calibration?.refRateA ?? weightedMedian(ratesA, weights);
  const refRateB = calibration?.refRateB ?? weightedMedian(ratesB, weights);
  return {
    refRateA,
    refRateB,
    source: calibration ? 'provided' : 'weighted-median',
    flashes: ratesA.length,
    calibration,
  };
}

export function gateRecord(rec, agg, cuts, gates, ledger, opts = {}) {
  const passTol = opts.passTol ?? PASS_TOL;
  const controlMax = opts.controlMax ?? CONTROL_MAX_FRAC;
  const minExpSec = opts.minExpSec ?? MIN_EXP_SEC;
  const minWindowFrac = opts.minWindowFrac ?? MIN_WINDOW_FRAC;
  const G = gates.length;
  const reports = new Array(G);
  for (let gi = 0; gi < G; gi++) {
    const g = gates[gi];
    const nominalExp = g.w1 - g.w0;
    const effExp = agg.gateExp[gi];
    const expFrac = nominalExp > 0 ? effExp / nominalExp : 0;
    const rateA = rateOf(agg.gateRefA[gi], effExp);
    const rateB = rateOf(agg.gateRefB[gi], effExp);
    const relA = ledger.refRateA > 0 ? rateA / ledger.refRateA - 1 : NaN;
    const relB = ledger.refRateB > 0 ? rateB / ledger.refRateB - 1 : NaN;
    const report = {
      id: g.id,
      kind: g.kind,
      state: g.state,
      window: { start: g.start, end: g.end, grace: g.grace, w1: g.w1 },
      rawA: agg.gateRawA[gi],
      rawB: agg.gateRawB[gi],
      refA: agg.gateRefA[gi],
      refB: agg.gateRefB[gi],
      effExp,
      nominalExp,
      expFrac,
      rateA,
      rateB,
      relA,
      relB,
      status: null,
      reasons: [],
    };
    // A gate whose real-window exposure is negligible (too short, or almost
    // entirely clipped by the record edges) cannot be decided this round.
    if (effExp < minExpSec || expFrac < minWindowFrac) {
      report.status = 'pending_retest';
      report.reasons.push(
        `insufficient exposure: ${effExp.toFixed(3)}s = ${(expFrac * 100).toFixed(1)}% of window`,
      );
    } else if (g.kind === 'control') {
      if (rateA <= controlMax * ledger.refRateA) {
        report.status = 'pass';
      } else {
        report.status = 'fail';
        report.reasons.push(`control not dark: rate ${rateA.toFixed(1)} > ${(controlMax * ledger.refRateA).toFixed(1)}`);
      }
    } else {
      const okA = Math.abs(relA) <= passTol;
      const okB = Math.abs(relB) <= passTol;
      if (okA && okB) {
        report.status = 'pass';
      } else {
        report.status = 'fail';
        if (!okA) report.reasons.push(`counter A off ledger by ${(relA * 100).toFixed(3)}%`);
        if (!okB) report.reasons.push(`counter B off ledger by ${(relB * 100).toFixed(3)}%`);
      }
    }
    reports[gi] = report;
  }
  return reports;
}

export function releaseList(reports) {
  return reports.filter((r) => r.status === 'pass').map((r) => r.id);
}

export function pendingList(reports) {
  return reports.filter((r) => r.status === 'pending_retest').map((r) => r.id);
}

// Per-segment rates inside a gate window, from the collectGateSeg matrices.
export function segmentContributions(agg, gates, gi) {
  const out = [];
  const nSeg = agg.nSeg;
  const G = agg.G;
  for (let s = 0; s < nSeg; s++) {
    const base = s * G + gi;
    const exp = agg.gateSegExp[base];
    if (!(exp > 0)) continue;
    out.push({
      seg: s,
      exp,
      refA: agg.gateSegRefA[base],
      refB: agg.gateSegRefB[base],
      rateA: agg.gateSegRefA[base] / exp,
      rateB: agg.gateSegRefB[base] / exp,
    });
  }
  return out;
}

// Per-sample contributions inside a gate's real window. This is the acquisition
// ground truth and is independent of how the operator sliced the hour, so the
// drop measurement and the hot-short traceback see the same early samples
// whatever segmentation was requested.
export function sampleContributions(prep, g) {
  const out = [];
  for (let i = 0; i < prep.n; i++) {
    const t0 = i === 0 ? 0 : prep.cum[i - 1];
    const t1 = prep.cum[i];
    const lo = Math.max(t0, g.w0);
    const hi = Math.min(t1, g.w1);
    if (hi <= lo + 1e-12) continue;
    const exp = hi - lo;
    const frac = exp / prep.dt[i];
    const refA = prep.rawA[i] * frac / prep.gain[i];
    out.push({
      sample: i,
      t0,
      t1,
      lo,
      hi,
      dur: prep.dt[i],
      exp,
      refA,
      rateA: refA / exp,
    });
  }
  return out;
}

// Exposure-weighted median-ish robust level used to isolate the steady
// brightness of a gate when some early short samples are hotter than the
// settled level. Bright outliers are trimmed; the steady level is the
// exposure-weighted mean of the remaining samples.
function robustLevelSamples(samples) {
  if (samples.length === 0) return NaN;
  const rates = samples.map((s) => s.rateA).sort((a, b) => a - b);
  const median = rates[Math.floor(rates.length / 2)];
  let num = 0;
  let den = 0;
  for (const s of samples) {
    if (s.rateA <= 1.2 * median) {
      num += s.refA;
      den += s.exp;
    }
  }
  if (!(den > 0)) {
    num = 0;
    den = 0;
    for (const s of samples) {
      num += s.refA;
      den += s.exp;
    }
  }
  return den > 0 ? num / den : NaN;
}

// Measure the brightness drop of a gate against the calibrated ledger and
// trace the earlier short samples that inflate the raw reading. Returns the
// full-window ratio (what a naive whole-window reading sees) and the robust
// settled level isolated from the hot early burst.
export function measureDrop(prep, agg, gates, gi, ledger) {
  const samples = sampleContributions(prep, gates[gi]);
  const full = rateOf(agg.gateRefA[gi], agg.gateExp[gi]);
  const fullRatio = full / ledger.refRateA;
  const robust = robustLevelSamples(samples);
  const robustRatio = robust / ledger.refRateA;
  const totalExp = samples.reduce((a, s) => a + s.exp, 0);

  const rates = samples.map((s) => s.rateA).sort((a, b) => a - b);
  const median = rates.length ? rates[Math.floor(rates.length / 2)] : NaN;

  // Hot short samples: individually short, clearly above the settled level, a
  // minority of the exposure, and — crucially — early. These are what a naive
  // reading absorbs and what pushes the whole-window rate back up.
  const hot = samples
    .filter((s) => s.dur <= SHORT_DT && s.rateA >= HOT_FACTOR * median && s.exp / totalExp <= 0.2)
    .map((s) => ({
      sample: s.sample,
      t0: s.lo,
      t1: s.hi,
      durationSec: s.exp,
      rateA: s.rateA,
      refA: s.refA,
      exposureShare: s.exp / totalExp,
      excessCounts: (s.rateA - robust) * s.exp,
    }));

  return {
    gate: gates[gi].id,
    ledgerRateA: ledger.refRateA,
    fullRateA: full,
    fullRatio,
    fullDrop: 1 - fullRatio,
    robustRateA: robust,
    robustRatio,
    drop: 1 - robustRatio,
    hotShortSegments: hot,
  };
}

// Attribution: return the real exposure spans that back a gate's decision.
// With overlapping gates the same span may legitimately belong to more than
// one gate; what matters is that each gate's evidence stays inside its own
// true window (including the late-arrival grace and range changes).
export function attribution(agg, gates, gi, cuts) {
  const g = gates[gi];
  const evidence = [];
  const nSeg = agg.nSeg;
  const G = agg.G;
  const t0 = cuts[0];
  for (let s = 0; s < nSeg; s++) {
    const base = s * G + gi;
    const exp = agg.gateSegExp[base];
    if (!(exp > 0)) continue;
    const segT0 = cuts[s];
    const segT1 = cuts[s + 1];
    const lo = Math.max(segT0, g.w0);
    const hi = Math.min(segT1, g.w1);
    if (hi <= lo) continue;
    evidence.push({
      seg: s,
      span: [lo, hi],
      effExp: exp,
      refA: agg.gateSegRefA[base],
      withinWindow: lo >= g.w0 - 1e-9 && hi <= g.w1 + 1e-9,
    });
  }
  const covered = evidence.reduce((a, e) => a + e.effExp, 0);
  return {
    gate: g.id,
    window: [g.w0, g.w1],
    evidence,
    coveredExp: covered,
    gateExp: agg.gateExp[gi],
    consistent: Math.abs(covered - agg.gateExp[gi]) <= 1e-6 * Math.max(1, agg.gateExp[gi]),
    allWithinWindow: evidence.every((e) => e.withinWindow),
  };
}

// Collect the set of collector ranges touched inside a gate's real window.
export function rangesTouched(prep, g) {
  const touched = new Set();
  for (let i = 0; i < prep.n; i++) {
    const t0 = i === 0 ? 0 : prep.cum[i - 1];
    const t1 = prep.cum[i];
    if (t1 <= g.w0) continue;
    if (t0 >= g.w1) break;
    touched.add(prep.range[i]);
  }
  return [...touched];
}
