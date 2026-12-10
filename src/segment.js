// Segmentation and partition-invariant aggregation.
//
// The central guarantee: a gate's effective exposure and range-normalised
// counts are accumulated by splitting the timeline into elementary spans
// (bounded by sample edges, gate window edges, collector range changes and
// operator cuts) and summing span contributions. Because every span carries
// a rate * duration that is added into the same accumulator, the result for a
// gate is a function of the samples and gate window only -- never of how the
// operator chopped the hour. Naive per-segment rate averaging would be
// biased whenever sampling density is uneven (the blind-band torture).

import { RANGE_GAIN } from './model.js';

export function prepareRecord(rec) {
  const n = rec.samples.length;
  const dt = new Float64Array(n);
  const rawA = new Float64Array(n);
  const rawB = new Float64Array(n);
  const gain = new Float64Array(n);
  const valid = new Uint8Array(n);
  const cum = new Float64Array(n); // cumulative end time of sample i
  const range = new Array(n);
  let t = 0;
  for (let i = 0; i < n; i++) {
    const s = rec.samples[i];
    dt[i] = s.dtSec;
    rawA[i] = s.rawA;
    rawB[i] = s.rawB;
    gain[i] = RANGE_GAIN[s.range];
    valid[i] = s.valid === false ? 0 : 1;
    range[i] = s.range;
    t += s.dtSec;
    cum[i] = t;
  }
  return { n, duration: rec.durationSec, dt, rawA, rawB, gain, valid, cum, range };
}

export function gateWindows(rec) {
  return rec.gates.map((g) => ({
    id: g.id,
    kind: g.kind ?? (g.state === 'open' ? 'flash' : 'control'),
    state: g.state,
    start: g.startSec,
    end: g.endSec,
    grace: g.lateGraceSec ?? 0,
    w0: g.startSec,
    w1: Math.min(rec.durationSec, g.endSec + (g.lateGraceSec ?? 0)),
  }));
}

// Turn an operator segmentation request into explicit boundaries.
export function planSegments(duration, dfn) {
  let cuts;
  if (typeof dfn === 'number') {
    cuts = uniformCuts(duration, dfn);
  } else if (dfn == null) {
    cuts = uniformCuts(duration, duration);
  } else if (dfn.mode === 'explicit') {
    cuts = normalizeCuts(duration, dfn.cuts);
  } else if (dfn.mode === 'varied') {
    cuts = variedCuts(duration, dfn.lengths);
  } else {
    cuts = uniformCuts(duration, dfn.lengthSec ?? duration);
  }
  const segments = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    // drop zero-length segments that can appear from duplicated boundaries
    if (cuts[k + 1] - cuts[k] <= 0) continue;
    segments.push({ index: segments.length, t0: cuts[k], t1: cuts[k + 1], dur: cuts[k + 1] - cuts[k] });
  }
  return { cuts, segments, source: dfn };
}

function uniformCuts(duration, length) {
  if (!(length > 0)) throw new Error('segment length must be > 0');
  const out = [0];
  let t = length;
  // The final boundary is always the record end. The last segment is therefore
  // the short "corner" remainder when duration is not a whole multiple; it is
  // kept, never truncated.
  while (t < duration - 1e-12) {
    out.push(t);
    t += length;
  }
  out.push(duration);
  return Float64Array.from(dedupe(out));
}

function normalizeCuts(duration, raw) {
  const out = [0, ...(raw ?? []), duration];
  for (const c of out) if (!(c >= 0 && c <= duration + 1e-9)) throw new Error(`cut ${c} outside [0,${duration}]`);
  out.sort((x, y) => x - y);
  return Float64Array.from(dedupe(out));
}

function variedCuts(duration, lengths) {
  if (!Array.isArray(lengths) || lengths.length === 0) throw new Error('varied segmentation needs lengths');
  const out = [0];
  let t = 0;
  let k = 0;
  while (t < duration - 1e-12) {
    const L = lengths[k % lengths.length];
    if (!(L > 0)) throw new Error('varied segment length must be > 0');
    t = Math.min(duration, t + L);
    out.push(t);
    k++;
  }
  return Float64Array.from(dedupe(out));
}

function dedupe(arr) {
  const out = [];
  for (const v of arr) {
    if (out.length === 0 || v - out[out.length - 1] > 1e-12) out.push(v);
  }
  return out;
}

function buildEdges(gates) {
  const G = gates.length;
  const E = G * 2;
  const tmp = [];
  for (let gi = 0; gi < G; gi++) {
    tmp.push({ t: gates[gi].w0, gi, add: 1 });
    tmp.push({ t: gates[gi].w1, gi, add: 0 });
  }
  tmp.sort((a, b) => a.t - b.t || b.add - a.add);
  const edgesT = new Float64Array(E);
  const edgesGi = new Int32Array(E);
  const edgesAdd = new Uint8Array(E);
  for (let i = 0; i < E; i++) {
    edgesT[i] = tmp[i].t;
    edgesGi[i] = tmp[i].gi;
    edgesAdd[i] = tmp[i].add;
  }
  return { E, edgesT, edgesGi, edgesAdd };
}

function upperBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function allocateAggregate(nSeg, G, collect) {
  return {
    nSeg,
    G,
    collect,
    segRawA: new Float64Array(nSeg),
    segRawB: new Float64Array(nSeg),
    segRefA: new Float64Array(nSeg),
    segRefB: new Float64Array(nSeg),
    segExp: new Float64Array(nSeg),
    gateRawA: new Float64Array(G),
    gateRawB: new Float64Array(G),
    gateRefA: new Float64Array(G),
    gateRefB: new Float64Array(G),
    gateExp: new Float64Array(G),
    gateSegRawA: collect ? new Float64Array(nSeg * G) : null,
    gateSegRefA: collect ? new Float64Array(nSeg * G) : null,
    gateSegRefB: collect ? new Float64Array(nSeg * G) : null,
    gateSegExp: collect ? new Float64Array(nSeg * G) : null,
    totalRawA: 0,
    totalRawB: 0,
    totalRefA: 0,
    totalRefB: 0,
    totalExp: 0,
  };
}

function addInto(dst, src) {
  for (let k = 0; k < src.segRawA.length; k++) {
    dst.segRawA[k] += src.segRawA[k];
    dst.segRawB[k] += src.segRawB[k];
    dst.segRefA[k] += src.segRefA[k];
    dst.segRefB[k] += src.segRefB[k];
    dst.segExp[k] += src.segExp[k];
  }
  for (let k = 0; k < src.gateRawA.length; k++) {
    dst.gateRawA[k] += src.gateRawA[k];
    dst.gateRawB[k] += src.gateRawB[k];
    dst.gateRefA[k] += src.gateRefA[k];
    dst.gateRefB[k] += src.gateRefB[k];
    dst.gateExp[k] += src.gateExp[k];
  }
  if (src.collect && dst.collect) {
    const gsr = src.gateSegRawA;
    for (let k = 0; k < gsr.length; k++) {
      dst.gateSegRawA[k] += gsr[k];
      dst.gateSegRefA[k] += src.gateSegRefA[k];
      dst.gateSegRefB[k] += src.gateSegRefB[k];
      dst.gateSegExp[k] += src.gateSegExp[k];
    }
  }
  dst.totalRawA += src.totalRawA;
  dst.totalRawB += src.totalRawB;
  dst.totalRefA += src.totalRefA;
  dst.totalRefB += src.totalRefB;
  dst.totalExp += src.totalExp;
}

export function combineAggregate(parts, nSeg, G, collect) {
  const out = allocateAggregate(nSeg, G, collect);
  for (const p of parts) addInto(out, p);
  return out;
}

// Aggregate samples [start,end) against a fixed segmentation and gate set.
// Outputs are additive, so disjoint sample ranges can be summed.
export function aggregate(prep, cuts, gates, opts = {}) {
  const start = opts.sampleStart ?? 0;
  const end = opts.sampleEnd ?? prep.n;
  const G = gates.length;
  const nSeg = cuts.length - 1;
  const collect = opts.collectGateSeg !== false;
  const out = opts.out ?? allocateAggregate(nSeg, G, collect);

  const { E, edgesT, edgesGi, edgesAdd } = buildEdges(gates);
  const active = new Int32Array(G);
  const pos = new Int32Array(G).fill(-1);
  let activeLen = 0;

  const tStart = start === 0 ? 0 : prep.cum[start - 1];
  let segIdx = upperBound(cuts, tStart) - 1;
  if (segIdx < 0) segIdx = 0;
  let cutPtr = segIdx + 1;

  let edgePtr = 0;
  while (edgePtr < E && edgesT[edgePtr] <= tStart) edgePtr++;
  for (let gi = 0; gi < G; gi++) {
    if (gates[gi].w0 <= tStart && gates[gi].w1 > tStart) {
      pos[gi] = activeLen;
      active[activeLen++] = gi;
    }
  }

  const scratch = new Float64Array(64);
  let scratchLen = 64;

  for (let i = start; i < end; i++) {
    const t0 = i === 0 ? 0 : prep.cum[i - 1];
    const t1 = prep.cum[i];
    const dt = prep.dt[i];

    // Collect interior breakpoints (strictly inside the sample).
    let nbp = 0;
    for (let ep = edgePtr; ep < E && edgesT[ep] < t1; ep++) {
      if (edgesT[ep] > t0) {
        if (nbp === scratchLen) { scratchLen *= 2; const s2 = new Float64Array(scratchLen); s2.set(scratch); scratch = s2; }
        scratch[nbp++] = edgesT[ep];
      }
    }
    const C = cuts.length;
    for (let cp = cutPtr; cp < C && cuts[cp] < t1; cp++) {
      if (cuts[cp] > t0) {
        if (nbp === scratchLen) { scratchLen *= 2; const s2 = new Float64Array(scratchLen); s2.set(scratch); scratch = s2; }
        scratch[nbp++] = cuts[cp];
      }
    }
    // insertion sort the few breakpoints
    for (let x = 1; x < nbp; x++) {
      const v = scratch[x];
      let y = x - 1;
      while (y >= 0 && scratch[y] > v) { scratch[y + 1] = scratch[y]; y--; }
      scratch[y + 1] = v;
    }

    let a = t0;
    for (let bIdx = 0; bIdx <= nbp; bIdx++) {
      const b = bIdx === nbp ? t1 : scratch[bIdx];
      if (b <= a + 1e-15) continue;

      while (edgePtr < E && edgesT[edgePtr] <= a) {
        const gi = edgesGi[edgePtr];
        if (edgesAdd[edgePtr]) {
          if (pos[gi] < 0) { pos[gi] = activeLen; active[activeLen++] = gi; }
        } else {
          const p = pos[gi];
          if (p >= 0) {
            const last = activeLen - 1;
            const g2 = active[last];
            active[p] = g2; pos[g2] = p; activeLen--; pos[gi] = -1;
          }
        }
        edgePtr++;
      }
      while (cutPtr < C && cuts[cutPtr] <= a) { segIdx++; cutPtr++; }

      const span = b - a;
      const v = prep.valid[i];
      if (v) {
        const nativeA = prep.rawA[i] * (span / dt);
        const nativeB = prep.rawB[i] * (span / dt);
        const refA = nativeA / prep.gain[i];
        const refB = nativeB / prep.gain[i];

        out.segRawA[segIdx] += nativeA;
        out.segRawB[segIdx] += nativeB;
        out.segRefA[segIdx] += refA;
        out.segRefB[segIdx] += refB;
        out.segExp[segIdx] += span;
        out.totalRawA += nativeA;
        out.totalRawB += nativeB;
        out.totalRefA += refA;
        out.totalRefB += refB;
        out.totalExp += span;

        const segBase = segIdx * G;
        for (let k = 0; k < activeLen; k++) {
          const gi = active[k];
          out.gateRawA[gi] += nativeA;
          out.gateRawB[gi] += nativeB;
          out.gateRefA[gi] += refA;
          out.gateRefB[gi] += refB;
          out.gateExp[gi] += span;
          if (collect) {
            const base = segBase + gi;
            out.gateSegRawA[base] += nativeA;
            out.gateSegRefA[base] += refA;
            out.gateSegRefB[base] += refB;
            out.gateSegExp[base] += span;
          }
        }
      }
      a = b;
    }
  }
  return out;
}
