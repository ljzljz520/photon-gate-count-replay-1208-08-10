#!/usr/bin/env node
// Replay benchmark: 12,000,000 counts through the review path on two cores.
//
// The hour is generated as exactly COUNTS samples with non-uniform spacing.
// Review is split by sample half across two worker threads; each worker
// aggregates its half against shared segmentation and gate cuts. Aggregation is
// additive over elementary spans, so the two halves combine exactly. The
// reported time is wall-clock end to end, including generation, worker startup,
// combine, calibration and gate records.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const COUNTS = Number(process.env.COUNTS ?? 12_000_000);
const WORKERS = Number(process.env.WORKERS ?? 2);

export function replayRecord(counts, durationSec = 3600) {
  const samples = new Array(counts);
  const unit = durationSec / counts;
  for (let i = 0; i < counts; i++) {
    // Dense core at 46-54% of the count, sparse elsewhere.
    const d = i > counts * 0.46 && i < counts * 0.54 ? unit * 0.01 : unit;
    samples[i] = { dtSec: d, tEndSec: 0, rawA: 1.0, rawB: 0.25, range: i < counts / 2 ? 'high' : 'low' };
  }
  let acc = 0;
  for (let i = 0; i < counts; i++) {
    acc += samples[i].dtSec;
    samples[i].tEndSec = acc;
  }
  // Rescale so the record spans exactly durationSec.
  const scale = durationSec / acc;
  acc = 0;
  for (let i = 0; i < counts; i++) {
    samples[i].dtSec *= scale;
    acc += samples[i].dtSec;
    samples[i].tEndSec = acc;
  }
  const gates = [];
  for (let k = 0; k < 8; k++) {
    const s = (durationSec / 8) * k + 5;
    gates.push({ id: `G${k}`, state: 'open', kind: 'flash', startSec: s, endSec: s + 30 });
  }
  return { durationSec, samples, gates, calibration: { refRateA: 1.0, refRateB: 0.25 } };
}

function startWorker(rec, sampleStart, sampleEnd, segment) {
  return new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(import.meta.url), {
      workerData: { rec, sampleStart, sampleEnd, segment },
      // Do not transfer the record; structured-clone shares nothing but is fine.
    });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => {
      if (code !== 0) reject(new Error(`worker exited ${code}`));
    });
  });
}

if (!isMainThread && workerData && workerData.rec) {
  const { prepareRecord, gateWindows, planSegments, aggregate } = await import('../src/segment.js');
  const prep = prepareRecord(workerData.rec);
  const gates = gateWindows(workerData.rec);
  const plan = planSegments(workerData.rec.durationSec, workerData.segment);
  const agg = aggregate(prep, plan.cuts, gates, {
    sampleStart: workerData.sampleStart,
    sampleEnd: workerData.sampleEnd,
    collectGateSeg: false,
  });
  const arrays = {};
  const names = [
    'segRawA', 'segRawB', 'segRefA', 'segRefB', 'segExp',
    'gateRawA', 'gateRawB', 'gateRefA', 'gateRefB', 'gateExp',
  ];
  for (const nm of names) arrays[nm] = agg[nm];
  parentPort.postMessage({
    arrays,
    scalars: {
      totalRawA: agg.totalRawA,
      totalRawB: agg.totalRawB,
      totalRefA: agg.totalRefA,
      totalRefB: agg.totalRefB,
      totalExp: agg.totalExp,
    },
    nSeg: agg.nSeg,
    G: agg.G,
  });
} else if (isMainThread) {
  const t0 = performance.now();
  const rec = replayRecord(COUNTS);
  const tBuild = performance.now();
  const n = rec.samples.length;
  const segment = 37.5;

  const results = await Promise.all([
    startWorker(rec, 0, Math.floor(n / 2), segment),
    startWorker(rec, Math.floor(n / 2), n, segment),
  ]);
  const tWorkers = performance.now();

  const { combineAggregate } = await import('../src/segment.js');
  const G = results[0].G;
  const nSeg = results[0].nSeg;
  const combined = combineAggregate(results.map((r) => ({ ...r.arrays, ...r.scalars, collect: false, nSeg, G })), nSeg, G, false);
  const tCombine = performance.now();

  const { prepareRecord, gateWindows, planSegments } = await import('../src/segment.js');
  const gates = gateWindows(rec);
  const plan = planSegments(rec.durationSec, segment);
  const { calibrate, gateRecord } = await import('../src/analysis.js');
  const ledger = calibrate(rec, combined, gates, rec.calibration);
  const reports = gateRecord(rec, combined, plan.cuts, gates, ledger);
  const tEnd = performance.now();

  let countsTot = 0;
  for (const s of rec.samples) countsTot += s.rawA;
  const release = reports.filter((r) => r.status === 'pass').map((r) => r.id);

  console.log(JSON.stringify({
    counts: COUNTS,
    samples: n,
    workers: WORKERS,
    countsProcessed: countsTot,
    ms: {
      build: +(tBuild - t0).toFixed(1),
      workers: +(tWorkers - tBuild).toFixed(1),
      combine: +(tCombine - tWorkers).toFixed(1),
      analyse: +(tEnd - tCombine).toFixed(1),
      total: +(tEnd - t0).toFixed(1),
    },
    release,
  }, null, 2));

  if (tEnd - t0 > 2200) {
    console.error(`BENCH FAIL: total ${(tEnd - t0).toFixed(1)}ms > 2200ms`);
    process.exit(1);
  }
  for (const r of reports) {
    if (!Number.isFinite(r.rateA)) {
      console.error(`BAD REPORT ${r.id}`);
      process.exit(1);
    }
  }
}
