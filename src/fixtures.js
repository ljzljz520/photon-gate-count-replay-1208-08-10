// Deterministic record builders. These stand in for the real one-hour
// acquisition exports so the tool can be exercised end-to-end.

// Reference-range counting rates at full flash. Counter B sees the same light
// at a lower gain. Both counters are background-subtracted by the acquisition,
// so a closed gate reads zero on both.
const RATE_A = 1000;   // counts/s, reference range
const RATE_B = 250;

// Scene brightness scale shared by every gate in a record. A gate's own
// `brightness` multiplies total scene light only when it is the sole source of
// light in that span.
const FULL = 1;

export function windowOf(g, duration) {
  return { w0: Math.max(0, g.startSec), w1: Math.min(duration, g.endSec + (g.lateGraceSec ?? 0)) };
}

// Build a record from a slice plan.
//
// The record is generated so that a gate's normalised count rate is *exactly*
// RATE_A for a full-brightness flash, wherever its window sits, regardless of
// how the underlying samples are spaced. Each sample carries an integral
// `rawA`, `rawB` in its native range. Overlapping gates are understood to be
// observing one and the same scene light, so the scene level in a span is the
// maximum brightness of the covering flash gates, not their sum.
export function buildRecord(spec) {
  const duration = spec.durationSec;
  const gates = spec.gates.map((g) => ({
    id: g.id,
    state: g.state ?? 'open',
    kind: g.kind ?? (g.state === 'closed' ? 'control' : 'flash'),
    startSec: g.startSec,
    endSec: g.endSec,
    lateGraceSec: g.lateGraceSec ?? 0,
    brightness: g.brightness ?? FULL,
    hot: g.hot ?? null, // { sec, brightness }
  }));
  const windows = gates.map((g) => ({ ...g, ...windowOf(g, duration) }));

  // Explicit slice plan. Gate edges are expected to sit on sample edges (as
  // they do in the acquisition exports), so each sample belongs wholly to the
  // inside or outside of a gate and raw counts stay consistent with normalised
  // rates under any later segmentation.
  const ivs = [];
  let t = 0;
  for (const iv of spec.intervals) {
    const dt = Math.min(iv.dt, duration - t);
    if (dt <= 1e-12) break;
    ivs.push({ t0: t, t1: t + dt, dt, range: iv.range ?? 'high' });
    t += dt;
  }
  if (Math.abs(t - duration) > 1e-9) {
    ivs.push({ t0: t, t1: duration, dt: duration - t, range: 'high' });
  }
  for (const iv of ivs) {
    if (spec.rangeBreakSec != null && iv.t0 >= spec.rangeBreakSec - 1e-9) iv.range = 'low';
  }

  // For each sample, split by gate-window edges and by collector range edges,
  // accumulate reference counts on each elementary span, then emit raw counts.
  const samples = new Array(ivs.length);
  for (let k = 0; k < ivs.length; k++) {
    const iv = ivs[k];
    const cutsIn = [iv.t0, iv.t1];
    for (const w of windows) {
      if (w.w0 > iv.t0 && w.w0 < iv.t1) cutsIn.push(w.w0);
      if (w.w1 > iv.t0 && w.w1 < iv.t1) cutsIn.push(w.w1);
    }
    cutsIn.sort((a, b) => a - b);

    let totalRawA = 0;
    let totalRawB = 0;
    for (let s = 0; s + 1 < cutsIn.length; s++) {
      const a = cutsIn[s];
      const b = cutsIn[s + 1];
      const span = b - a;
      if (span <= 0) continue;
      const mid = (a + b) / 2;
      // scene level in this elementary span: max brightness among covering
      // flash gates, plus any hot increment that covers the span.
      let scene = 0;
      let hot = 0;
      for (let gi = 0; gi < gates.length; gi++) {
        const w = windows[gi];
        if (mid < w.w0 || mid >= w.w1) continue;
        const g = gates[gi];
        if (g.kind !== 'flash') continue;
        scene = Math.max(scene, g.brightness);
        if (g.hot && mid < w.w0 + g.hot.sec) {
          hot = Math.max(hot, g.hot.brightness - g.brightness);
        }
      }
      const refA = RATE_A * (scene + hot) * span;
      const refB = RATE_B * (scene + hot) * span;

      const range = mid >= (spec.rangeBreakSec ?? Infinity) ? 'low' : iv.range;
      const gain = range === 'low' ? 2.5 : 1.0;
      totalRawA += refA * gain;
      totalRawB += refB * gain;
    }
    samples[k] = { dtSec: iv.dt, tEndSec: iv.t1, range: iv.range, rawA: totalRawA, rawB: totalRawB };
  }

  return {
    durationSec: duration,
    samples,
    gates,
    // Calibrated whole-band count ledger (the band's masking standard).
    calibration: { refRateA: RATE_A, refRateB: RATE_B },
  };
}

export function intervalPlan(duration, lengths) {
  const out = [];
  let t = 0;
  let k = 0;
  while (t < duration - 1e-12) {
    const L = lengths[k % lengths.length];
    const dt = Math.min(L, duration - t);
    out.push({ dt, t0: t, t1: t + dt });
    t += dt;
    k++;
  }
  return out;
}

function blindIntervals(duration, coreStart, coreLen, fine, coarse) {
  const intervals = [];
  for (let t = 0; t < coreStart; t += coarse) intervals.push({ dt: coarse });
  for (let i = 0; i < coreLen / fine; i++) intervals.push({ dt: fine });
  for (let t = coreStart + coreLen; t < duration; t += coarse) intervals.push({ dt: coarse });
  return intervals;
}

// The blind-band torture record. Flash gates sit inside a 10s dense stretch of
// tiny samples; the rest of the hour is sparsely sampled. Naive per-segment
// averaging of rates is badly biased here, additive aggregation is not.
// Gate edges are placed on the dense grid. 5 flash + 5 dark controls.
export function blindBandSpec() {
  const duration = 3600;
  const intervals = blindIntervals(duration, 900, 10, 0.02, 2);
  const gates = [
    { id: 'F1', startSec: 100, endSec: 112 },
    { id: 'F2', startSec: 400, endSec: 416 },
    { id: 'F3', startSec: 905, endSec: 910 },
    { id: 'F4', startSec: 1500, endSec: 1518 },
    { id: 'F5', startSec: 2200, endSec: 2226 },
    { id: 'C1', state: 'closed', startSec: 60, endSec: 80 },
    { id: 'C2', state: 'closed', startSec: 300, endSec: 330 },
    { id: 'C3', state: 'closed', startSec: 700, endSec: 730 },
    { id: 'C4', state: 'closed', startSec: 1800, endSec: 1850 },
    { id: 'C5', state: 'closed', startSec: 3000, endSec: 3030 },
  ];
  return { durationSec: duration, intervals, gates };
}

// Half-brightness variant of F3, with a bright burst confined to the first
// few dense samples so a naive whole-window reading is lifted back toward the
// ledger. The settled level dominates by exposure; the drop stays measurable,
// and the hot early short sub-spans are individually traceable.
export function halfBrightnessSpec() {
  const spec = blindBandSpec();
  const f3 = spec.gates.find((g) => g.id === 'F3');
  f3.brightness = 0.5;
  f3.hot = { sec: 0.06, brightness: 9 };
  return spec;
}

export function retestSpec() {
  const duration = 3600;
  const z0 = 2400;
  const intervals = blindIntervals(duration, z0, 20, 0.02, 2);
  const gates = [
    { id: 'G1', startSec: 200, endSec: 214 },
    // Partial overlap: G2's tail wraps late past its nominal end; G3 overlaps
    // it and straddles the collector range change at 2400. Edges sit on the
    // dense 20ms grid (2400-2420).
    { id: 'G2', startSec: 2380, endSec: 2400, lateGraceSec: 4 },
    { id: 'G3', startSec: 2396, endSec: 2409 },
    // P1 sits in the dense grid so its short window is sampled cleanly, but is
    // too short to decide; P2 lies wholly beyond the record end -> pending.
    { id: 'P1', startSec: 2402, endSec: 2402.2 },
    { id: 'P2', startSec: 3600, endSec: 3610 },
    // K1 clipped by the record end; its corner exposure must still count.
    { id: 'K1', startSec: 3596, endSec: 3602 },
    { id: 'C1', state: 'closed', startSec: 500, endSec: 540 },
  ];
  return { durationSec: duration, intervals, gates, rangeBreakSec: 2400 };
}

// Retest round: the same gates, but real short flashes supplied for the two
// gates that could not be decided. Only P1/P2 change; every other gate keeps
// its original window, so their reports and release status are untouched.
export function retestRound2Spec() {
  const spec = retestSpec();
  const p1 = spec.gates.find((g) => g.id === 'P1');
  const p2 = spec.gates.find((g) => g.id === 'P2');
  // P1: a real short flash, aligned to the dense grid.
  p1.startSec = 2403;
  p1.endSec = 2407;
  // P2: moved inside the record with a real exposure, aligned to the 2s grid.
  p2.startSec = 3400;
  p2.endSec = 3412;
  return spec;
}

export function buildFromSpec(spec) {
  return buildRecord(spec);
}
