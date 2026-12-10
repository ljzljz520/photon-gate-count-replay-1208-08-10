// Core data model for a one-hour dual-counter low-light acquisition record.
//
// Time base: all times are seconds from record start. A record is a stream of
// counter samples. Sample i covers the half-open interval (t0_i, t1_i] with
// duration dt_i, carrying the integer-ish raw counts accumulated in that
// interval for counter A and counter B, plus the collector range that was
// active during that interval. Samples may be unevenly spaced: the "blind
// band" deliberately mixes short (dense) and long (sparse) intervals.

export class ModelError extends Error {}

export const RANGE_GAIN = Object.freeze({
  // Calibrated collector gain per range. Counts are normalised to the
  // reference range before any rate comparison.
  high: 1.0,
  low: 2.5,
});

export function validateRecord(rec) {
  if (!rec || typeof rec !== 'object') throw new ModelError('record must be an object');
  if (!(rec.durationSec > 0)) throw new ModelError('durationSec must be > 0');
  if (!Array.isArray(rec.samples) || rec.samples.length < 2) {
    throw new ModelError('record.samples must have at least 2 samples');
  }
  if (!Array.isArray(rec.gates)) throw new ModelError('record.gates must be an array');

  let prevEnd = 0;
  for (let i = 0; i < rec.samples.length; i++) {
    const s = rec.samples[i];
    if (!(s.dtSec > 0)) throw new ModelError(`sample ${i}: dtSec must be > 0`);
    const end = prevEnd + s.dtSec;
    if (Math.abs(end - s.tEndSec) > 1e-9) {
      throw new ModelError(`sample ${i}: tEndSec ${s.tEndSec} != accumulated ${end}`);
    }
    if (!Number.isFinite(s.rawA) || s.rawA < 0) throw new ModelError(`sample ${i}: bad rawA`);
    if (!Number.isFinite(s.rawB) || s.rawB < 0) throw new ModelError(`sample ${i}: bad rawB`);
    if (!(s.range in RANGE_GAIN)) throw new ModelError(`sample ${i}: unknown range ${s.range}`);
    prevEnd = end;
  }
  if (Math.abs(prevEnd - rec.durationSec) > 1e-6) {
    throw new ModelError(`samples cover ${prevEnd}s, record duration is ${rec.durationSec}s`);
  }

  const ids = new Set();
  for (const g of rec.gates) {
    if (!g.id || ids.has(g.id)) throw new ModelError(`duplicate/missing gate id: ${g.id}`);
    ids.add(g.id);
    if (!(g.endSec > g.startSec)) throw new ModelError(`gate ${g.id}: endSec <= startSec`);
    if (g.startSec < 0 || g.endSec > rec.durationSec + 1e-9) {
      throw new ModelError(`gate ${g.id}: outside record bounds`);
    }
    if (g.state !== 'open' && g.state !== 'closed') {
      throw new ModelError(`gate ${g.id}: state must be open|closed`);
    }
    // A late arrival is a sample whose acquisition stamp lands after the
    // nominal gate end but still inside the gate's grace window. The window
    // is part of the gate's real exposure budget.
    const grace = g.lateGraceSec ?? 0;
    if (grace < 0) throw new ModelError(`gate ${g.id}: lateGraceSec must be >= 0`);
  }
  return rec;
}

export function sampleIntervals(rec) {
  let t0 = 0;
  const out = new Array(rec.samples.length);
  for (let i = 0; i < rec.samples.length; i++) {
    const s = rec.samples[i];
    const t1 = t0 + s.dtSec;
    out[i] = { i, t0, t1, dt: s.dtSec, rawA: s.rawA, rawB: s.rawB, range: s.range };
    t0 = t1;
  }
  return out;
}

// Deterministic PRNG (mulberry32) so fixtures and benchmarks are reproducible.
export function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
