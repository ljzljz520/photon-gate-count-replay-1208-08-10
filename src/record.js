// Compact columnar record. Large acquisition exports are not arrays of JS
// objects; they are columns of typed values. Keeping them columnar lets the
// review split cleanly across workers via SharedArrayBuffer with no cloning.

import { RANGE_GAIN } from './model.js';

export const RANGE_CODE = Object.freeze({ high: 0, low: 1 });
export const RANGE_NAME = Object.freeze({ 0: 'high', 1: 'low' });

export class ColumnarRecord {
  constructor({ durationSec, n, dt, rawA, rawB, range, valid, gates, calibration }) {
    this.durationSec = durationSec;
    this.n = n;
    this.dt = dt;
    this.rawA = rawA;
    this.rawB = rawB;
    this.range = range; // Uint8Array of RANGE_CODE
    this.valid = valid; // Uint8Array 1/0
    this.gates = gates;
    this.calibration = calibration ?? null;
  }
}

// Build a columnar record from a plain spec of `{dtSec, rawA, rawB, range, valid}`.
export function columnarFromRows(rows, durationSec, gates, calibration) {
  const n = rows.length;
  const dt = new Float64Array(n);
  const rawA = new Float64Array(n);
  const rawB = new Float64Array(n);
  const range = new Uint8Array(n);
  const valid = new Uint8Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    dt[i] = r.dtSec;
    rawA[i] = r.rawA;
    rawB[i] = r.rawB;
    range[i] = RANGE_CODE[r.range ?? 'high'];
    valid[i] = r.valid === false ? 0 : 1;
    acc += r.dtSec;
  }
  if (!(durationSec > 0)) durationSec = acc;
  return new ColumnarRecord({ durationSec, n, dt, rawA, rawB, range, valid, gates, calibration });
}

// Prepare the flat, gain-mapped arrays the aggregator consumes. Shares the
// underlying columns; only derived columns are allocated.
export function prepareColumns(rec) {
  const n = rec.n;
  const gain = new Float64Array(n);
  const cum = new Float64Array(n);
  let t = 0;
  for (let i = 0; i < n; i++) {
    gain[i] = RANGE_GAIN[RANGE_NAME[rec.range[i]] ?? 'high'];
    t += rec.dt[i];
    cum[i] = t;
  }
  return {
    n,
    duration: rec.durationSec,
    dt: rec.dt,
    rawA: rec.rawA,
    rawB: rec.rawB,
    gain,
    valid: rec.valid,
    cum,
    range: rec.range,
  };
}

// Columnar-friendly validation without per-sample objects.
export function validateColumns(rec) {
  if (!(rec.durationSec > 0)) throw new Error('durationSec must be > 0');
  if (!(rec.n >= 2)) throw new Error('record must have at least 2 samples');
  let acc = 0;
  for (let i = 0; i < rec.n; i++) {
    const d = rec.dt[i];
    if (!(d > 0)) throw new Error(`sample ${i}: dtSec must be > 0`);
    if (!Number.isFinite(rec.rawA[i]) || rec.rawA[i] < 0) throw new Error(`sample ${i}: bad rawA`);
    if (!Number.isFinite(rec.rawB[i]) || rec.rawB[i] < 0) throw new Error(`sample ${i}: bad rawB`);
    acc += d;
  }
  if (Math.abs(acc - rec.durationSec) > 1e-6) throw new Error(`samples cover ${acc}s != duration ${rec.durationSec}s`);
  const ids = new Set();
  for (const g of rec.gates) {
    if (!g.id || ids.has(g.id)) throw new Error(`duplicate/missing gate id: ${g.id}`);
    ids.add(g.id);
    if (!(g.endSec > g.startSec)) throw new Error(`gate ${g.id}: endSec <= startSec`);
  }
  return rec;
}

// Serialize to a compact binary blob (one header line + columns) for on-disk
// record files. Not required for the in-process path but useful for exports.
export function toJSON(rec) {
  const rows = [];
  for (let i = 0; i < rec.n; i++) {
    rows.push({ dtSec: rec.dt[i], rawA: rec.rawA[i], rawB: rec.rawB[i], range: RANGE_NAME[rec.range[i]], valid: rec.valid[i] === 1 });
  }
  return { durationSec: rec.durationSec, gates: rec.gates, calibration: rec.calibration, samples: rows };
}
