// Supplemental-shot ("retake") planning assistant.
//
// Inputs are one night of low-light observations cut into volumes of uneven
// density. A target's evidence is the width of its *effective* exposure:
// gain-normalised counts accumulated only from valid rows inside the target's
// observing window. Dark/empty controls never need a retake. The assistant
// ranks targets whose effective exposure is still short, recommends machine
// time (with a Poisson uncertainty interval), assigns candidate station slots
// without ever double-booking, and keeps every human lock in place.
//
// All aggregation is additive over rows, so the plan is a function of the
// observations alone and is byte-for-byte independent of how the night was
// sliced into volumes.

export const Z95 = 1.959963984540054; // two-sided 95% normal quantile
const EPS = 1e-12;

export class RetakeError extends Error {}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

// A volume is a batch of rows from one night. Rows are plain objects here for
// the ergonomic API; the benchmark path builds the same columns directly.
//   { targetId, dtSec, refCounts, valid?, sigmaScale?, stampedSec? }
// `refCounts` are already normalised to the reference collector range.
// `sigmaScale` simulates an acquisition miscalibration: counts are real but
// the reported per-reading sigma is multiplied by this factor (below 1 means
// the volume's uncertainty was reported spuriously narrow).
export function volumeColumns(rows) {
  const n = rows.length;
  const dt = new Float64Array(n);
  const ref = new Float64Array(n);
  const valid = new Uint8Array(n);
  const sigma = new Float64Array(n);
  const stamp = new Float64Array(n);
  const target = new Array(n);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    if (!r || !r.targetId) throw new RetakeError(`row ${i}: targetId required`);
    if (!(r.dtSec > 0)) throw new RetakeError(`row ${i}: dtSec must be > 0`);
    if (!Number.isFinite(r.refCounts) || r.refCounts < 0) {
      throw new RetakeError(`row ${i}: bad refCounts`);
    }
    const scale = r.sigmaScale ?? 1;
    if (!(scale > 0)) throw new RetakeError(`row ${i}: sigmaScale must be > 0`);
    dt[i] = r.dtSec;
    ref[i] = r.refCounts;
    valid[i] = r.valid === false ? 0 : 1;
    sigma[i] = scale;
    stamp[i] = r.stampedSec ?? 0;
    target[i] = r.targetId;
  }
  return { n, dt, ref, valid, sigma, stamp, target };
}

// ---------------------------------------------------------------------------
// Additive per-target accumulator
// ---------------------------------------------------------------------------

// Aggregate any number of volumes. Outputs are plain additive numbers, so
// disjoint row ranges can be summed on workers and combined exactly.
export function aggregateVolumes(volumes, targetIndex) {
  const acc = new Map();
  const perVolume = new Map();
  for (let v = 0; v < volumes.length; v++) {
    const vol = volumes[v];
    const cols = vol.columns ?? volumeColumns(vol.rows ?? []);
    const pvMap = new Map();
    for (let i = 0; i < cols.n; i++) {
      if (!cols.valid[i]) continue;
      const id = cols.target[i];
      let a = acc.get(id);
      if (!a) {
        a = blankTarget(id);
        acc.set(id, a);
        if (targetIndex && targetIndex.get(id) == null) {
          throw new RetakeError(`unknown target ${id}`);
        }
      }
      const dt = cols.dt[i];
      const c = cols.ref[i];
      const s2 = cols.sigma[i] * cols.sigma[i];
      // Poisson variance on the normalised counts; the volume's own sigma
      // scaling only widens/narrows its *reported* uncertainty, used by the
      // consistency check below.
      const variance = Math.max(c, EPS) * s2;
      a.rows += 1;
      a.exp += dt;
      a.counts += c;
      a.varSum += variance;
      a.stampMax = Math.max(a.stampMax, cols.stamp[i]);
      let pv = pvMap.get(id);
      if (!pv) {
        pv = { volume: v, targetId: id, rows: 0, exp: 0, counts: 0, varSum: 0 };
        pvMap.set(id, pv);
      }
      pv.rows += 1;
      pv.exp += dt;
      pv.counts += c;
      pv.varSum += variance;
    }
    for (const [id, pv] of pvMap) {
      if (!perVolume.has(id)) perVolume.set(id, []);
      perVolume.get(id).push(pv);
    }
  }
  return { acc, perVolume };
}

function blankTarget(id) {
  return { targetId: id, rows: 0, exp: 0, counts: 0, varSum: 0, stampMax: -Infinity };
}

// Columnar aggregation over typed arrays. `targetCode[i]` indexes `targets`.
// Additive over disjoint row ranges, so worker partials combine exactly.
export function aggregateColumns(cols, targets, rowStart = 0, rowEnd = cols.dt.length) {
  const M = targets.length;
  const rows = new Int32Array(M);
  const exp = new Float64Array(M);
  const counts = new Float64Array(M);
  const varSum = new Float64Array(M);
  const stampMax = new Float64Array(M).fill(-Infinity);
  for (let i = rowStart; i < rowEnd; i++) {
    if (!cols.valid[i]) continue;
    const m = cols.targetCode[i];
    const c = cols.ref[i];
    const s = cols.sigma[i];
    rows[m] += 1;
    exp[m] += cols.dt[i];
    counts[m] += c;
    varSum[m] += Math.max(c, EPS) * s * s;
    if (cols.stamp[i] > stampMax[m]) stampMax[m] = cols.stamp[i];
  }
  return { targets, rows, exp, counts, varSum, stampMax };
}

export function combineColumnar(partials, targets) {
  const M = targets.length;
  const rows = new Int32Array(M);
  const exp = new Float64Array(M);
  const counts = new Float64Array(M);
  const varSum = new Float64Array(M);
  const stampMax = new Float64Array(M).fill(-Infinity);
  for (const p of partials) {
    for (let m = 0; m < M; m++) {
      rows[m] += p.rows[m];
      exp[m] += p.exp[m];
      counts[m] += p.counts[m];
      varSum[m] += p.varSum[m];
      if (p.stampMax[m] > stampMax[m]) stampMax[m] = p.stampMax[m];
    }
  }
  return { targets, rows, exp, counts, varSum, stampMax };
}

// Turn a combined columnar aggregate into the evidence ledger used by the
// planner. Per-volume blocks are unavailable on this path; the chi-square
// guard instead receives one block per supplied partial (worker shard), which
// still detects inconsistent precision claims across the night.
export function ledgerFromColumnar(targets, combined, partials = [combined]) {
  const ledger = new Map();
  for (let m = 0; m < targets.length; m++) {
    const t = targets[m];
    const blocks = partials.map((p, v) => ({
      volume: v,
      targetId: t.id,
      rows: p.rows[m],
      exp: p.exp[m],
      counts: p.counts[m],
      varSum: p.varSum[m],
    })).filter((b) => b.rows > 0);
    const a = { targetId: t.id, rows: combined.rows[m], exp: combined.exp[m], counts: combined.counts[m], varSum: combined.varSum[m], stampMax: combined.stampMax[m] };
    ledger.set(t.id, evidenceOf(t, a, blocks));
  }
  return ledger;
}

// ---------------------------------------------------------------------------
// Evidence, uncertainty and retake need
// ---------------------------------------------------------------------------

// Build the evidence ledger for every declared target. Targets absent from the
// accumulator have zero exposure and are therefore the most deficient.
export function buildLedger(targets, aggregated) {
  const { acc, perVolume } = aggregated;
  const ledger = new Map();
  for (const t of targets) {
    const a = acc.get(t.id) ?? blankTarget(t.id);
    const vols = perVolume.get(t.id) ?? [];
    ledger.set(t.id, evidenceOf(t, a, vols));
  }
  return ledger;
}

// Uncertainty from a set of independent exposure blocks. Counts are Poisson;
// an honest block's reported variance equals its counts. The rate variance of
// a block is var(C)/T^2, so the inverse-variance weights are on the *rate*
// scale. When block rates disagree beyond sampling noise (chi-square), the
// Birge ratio inflates the uncertainty so the interval cannot be reported
// spuriously narrow.
function blockUncertainty(blocks) {
  const k = blocks.length;
  let wSum = 0;
  let muNum = 0;
  for (const b of blocks) {
    const T = Math.max(b.exp, EPS);
    b.rate = b.counts / T;
    b.rateVar = Math.max(b.varSum, EPS) / (T * T);
    b.weight = 1 / b.rateVar;
    wSum += b.weight;
    muNum += b.weight * b.rate;
  }
  const mu = wSum > 0 ? muNum / wSum : NaN;
  let chi2 = 0;
  for (const b of blocks) {
    chi2 += b.weight * (b.rate - mu) * (b.rate - mu);
  }
  const df = Math.max(k - 1, 0);
  const birge = df > 0 ? Math.sqrt(chi2 / df) : 1;
  const inflate = birge > 1 ? birge : 1;
  const seRate = k > 0 ? inflate / Math.sqrt(wSum) : NaN;
  return { mu, seRate, chi2, df, birge, k };
}

function evidenceOf(target, a, vols) {
  const blocks = vols.map((v) => ({ ...v }));
  // Whole-night aggregate as a single block too, so zero-volume targets still
  // carry defined statistics and the reported interval is never undefined.
  if (blocks.length === 0) {
    blocks.push({ volume: -1, targetId: target.id, rows: 0, exp: 0, counts: 0, varSum: EPS });
  }
  const u = blockUncertainty(blocks);
  const effExp = a.exp;
  const counts = a.counts;
  const rate = effExp > 0 ? counts / effExp : NaN;
  const rateLo = Number.isFinite(u.seRate) ? Math.max(0, u.mu - Z95 * u.seRate) : NaN;
  const rateHi = Number.isFinite(u.seRate) ? u.mu + Z95 * u.seRate : NaN;

  // Effective exposure needed to pin the rate to the target's evidence width.
  // With Poisson counts C over T, rate r = C/T and var(r) = r/T, so the
  // exposure at which the 95% relative half-width reaches the tolerance is
  // T* = (Z95 / tol)^2 / r.
  const tol = target.tolerance ?? 0.1;
  const rSafe = Number.isFinite(rate) && rate > 0 ? rate : (Number.isFinite(u.mu) ? u.mu : NaN);
  // An explicitly declared evidence width wins; otherwise derive the width
  // from the requested relative tolerance under Poisson statistics.
  const requiredExp = target.requiredExpSec
    ? target.requiredExpSec
    : Number.isFinite(rSafe) && rSafe > 0
      ? (Z95 / tol) ** 2 / rSafe
      : 0;
  const needExp = Math.max(0, requiredExp - effExp);
  const deficient = effExp + EPS < requiredExp;

  // Remaining machine time, with an interval propagated from the rate band.
  let remainLo = NaN;
  let remainHi = NaN;
  if (deficient && Number.isFinite(rSafe) && rSafe > 0) {
    const countsNeeded = rSafe * needExp;
    const halfCounts = Number.isFinite(u.seRate) ? Z95 * u.seRate * needExp : 0;
    remainLo = Math.max(0, (countsNeeded - halfCounts) / rateHi);
    remainHi = (countsNeeded + halfCounts) / Math.max(rateLo, EPS);
    if (!Number.isFinite(remainLo)) remainLo = needExp;
    if (!Number.isFinite(remainHi)) remainHi = needExp;
  }

  // Spuriously narrow reporting: blocks claim more precision than their
  // agreement supports. With Poisson counts an honest block has varSum ~=
  // counts; a chi-square far above its degrees of freedom exposes the lie.
  const suspicious = u.df > 0 && u.chi2 > chi2Limit(u.df);

  return {
    targetId: target.id,
    kind: target.kind,
    rows: a.rows,
    volumes: vols.length,
    effExp,
    counts,
    rate,
    rateInterval: [rateLo, rateHi],
    chi2: u.chi2,
    df: u.df,
    birge: u.birge,
    suspicious,
    requiredExp,
    needExp,
    deficient,
    remainSec: needExp,
    remainInterval: [remainLo, remainHi],
    volumeExposure: vols.map((v) => ({ volume: v.volume, exp: v.exp, counts: v.counts })),
    stampMax: a.stampMax,
  };
}

// 99.9% chi-square upper-tail threshold, df + a normal-approx margin. Stays
// dependency-free and is conservative for the small df values in play.
function chi2Limit(df) {
  const z = 3.0902;
  return Math.max(1, df + z * Math.sqrt(2 * df) + (2 / 3) * (z * z - 1));
}

// ---------------------------------------------------------------------------
// Planning: ranking and conflict-free slot assignment
// ---------------------------------------------------------------------------

// A slot is { id, stationId, startSec, endSec }. Locks are pre-seated
// allocations that the planner may never move or overwrite.
export function buildPlan(targets, ledger, slots, locks = []) {
  const lockByTarget = new Map();
  const busy = []; // { stationId, startSec, endSec, targetId, locked }
  for (const lk of locks) {
    const slot = slots.find((s) => s.id === lk.slotId);
    if (!slot) throw new RetakeError(`lock references unknown slot ${lk.slotId}`);
    const t = targets.find((x) => x.id === lk.targetId);
    if (!t) throw new RetakeError(`lock references unknown target ${lk.targetId}`);
    if (lockByTarget.has(lk.targetId)) throw new RetakeError(`duplicate lock for ${lk.targetId}`);
    lockByTarget.set(lk.targetId, { ...slot, locked: true });
    busy.push({ stationId: slot.stationId, startSec: slot.startSec, endSec: slot.endSec, targetId: lk.targetId, locked: true });
  }
  // Reject locks that collide with each other — a locked night must be legal.
  for (let i = 0; i < busy.length; i++) {
    for (let j = i + 1; j < busy.length; j++) {
      if (overlap(busy[i], busy[j])) {
        throw new RetakeError(`locked slots collide: ${busy[i].targetId} vs ${busy[j].targetId}`);
      }
    }
  }

  const candidates = [];
  for (const t of targets) {
    const e = ledger.get(t.id);
    if (!e) continue;
    if (t.kind === 'control') continue; // dark/empty controls never retake
    // Locks are unconditional: a human-seated target stays in the plan even
    // if its evidence has since reached the required width.
    if (!e.deficient && !lockByTarget.has(t.id)) continue;
    candidates.push({ target: t, evidence: e });
  }
  // Deterministic ranking: most under-exposed first (largest remaining need
  // relative to the required width), then worst relative precision, then id.
  candidates.sort((a, b) => {
    const sa = a.evidence.needExp / Math.max(a.evidence.requiredExp, EPS);
    const sb = b.evidence.needExp / Math.max(b.evidence.requiredExp, EPS);
    if (sb !== sa) return sb - sa;
    const ra = relWidth(a.evidence);
    const rb = relWidth(b.evidence);
    if (rb !== ra) return rb - ra;
    return a.target.id < b.target.id ? -1 : a.target.id > b.target.id ? 1 : 0;
  });

  const ranked = candidates.map((c) => c.target.id);
  const entries = [];
  for (const c of candidates) {
    const t = c.target;
    const e = c.evidence;
    const lock = lockByTarget.get(t.id);
    const slot = lock ? lock : assignSlot(slots, busy, e.remainSec);
    if (slot) {
      busy.push({
        stationId: slot.stationId,
        startSec: slot.startSec,
        endSec: slot.endSec,
        targetId: t.id,
        locked: !!slot.locked,
      });
    }
    entries.push({
      targetId: t.id,
      kind: t.kind,
      evidence: e,
      allocation: slot
        ? { slotId: slot.id, stationId: slot.stationId, startSec: slot.startSec, endSec: slot.endSec, locked: !!slot.locked }
        : null,
      unassignedReason: slot ? null : 'no free station slot long enough',
    });
  }
  return { ranked, entries, locks: locks.map((l) => ({ ...l })) };
}

function relWidth(e) {
  if (!Number.isFinite(e.rate) || e.rate <= 0) return Infinity;
  const half = (e.rateInterval[1] - e.rateInterval[0]) / 2;
  return half / e.rate;
}

function overlap(a, b) {
  return a.stationId === b.stationId && a.startSec < b.endSec - EPS && b.startSec < a.endSec - EPS;
}

// Earliest feasible free slot, with a deterministic station/slot order so the
// plan is reproducible. A slot must cover at least the recommended time.
function assignSlot(slots, busy, needSec) {
  const ordered = [...slots].sort((a, b) =>
    a.stationId < b.stationId ? -1 : a.stationId > b.stationId ? 1 : a.startSec - b.startSec || (a.id < b.id ? -1 : 1),
  );
  for (const slot of ordered) {
    if (slot.endSec - slot.startSec + EPS < needSec) continue;
    const trial = { stationId: slot.stationId, startSec: slot.startSec, endSec: slot.endSec };
    if (busy.some((b) => overlap(trial, b))) continue;
    return { ...slot, locked: false };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Late-data quarantine around human locks
// ---------------------------------------------------------------------------

// Rows explicitly stamped before a target's lock moment are stale relative to
// that lock. They are quarantined rather than applied, so a late-arriving old
// export can never overwrite a manually locked target. Rows without an old
// stamp (stampedSec 0, the night's own acquisition feed), rows for unlocked
// targets and post-lock rows pass through untouched.
export function quarantineStale(volumes, locks) {
  const lockAt = new Map(locks.map((l) => [l.targetId, l.lockedAtSec ?? 0]));
  const kept = [];
  const quarantined = [];
  for (const vol of volumes) {
    const rows = vol.rows ?? [];
    const keepRows = [];
    for (const r of rows) {
      const at = lockAt.get(r.targetId);
      const stamped = r.stampedSec ?? 0;
      if (at != null && at > 0 && stamped > 0 && stamped < at - EPS) {
        quarantined.push({ targetId: r.targetId, stampedSec: stamped, lockedAtSec: at });
      } else {
        keepRows.push(r);
      }
    }
    kept.push({ ...vol, rows: keepRows });
  }
  return { volumes: kept, quarantined };
}

// ---------------------------------------------------------------------------
// Sign-off state machine
// ---------------------------------------------------------------------------

// The observer iterates candidates over any number of rounds, approving or
// rejecting each. Decisions are last-write-wins per target. Dispatch is a pure
// projection of the final decisions onto the current plan, so the issued list
// always equals exactly what was signed off — nothing more, nothing less.
export class SignoffSession {
  constructor(plan) {
    this.plan = plan;
    this.decisions = new Map(); // targetId -> 'approved' | 'rejected'
    this.history = [];
  }

  decide(targetId, decision) {
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new RetakeError(`decision must be approved|rejected, got ${decision}`);
    }
    const entry = this.plan.entries.find((e) => e.targetId === targetId);
    if (!entry) throw new RetakeError(`${targetId} is not a retake candidate`);
    if (entry.allocation == null) {
      throw new RetakeError(`cannot sign off ${targetId}: no station slot was allocated`);
    }
    this.decisions.set(targetId, decision);
    this.history.push({ targetId, decision });
    return this;
  }

  // Replan with fresh evidence while keeping every decision already made.
  replan(newPlan) {
    this.plan = newPlan;
    for (const id of [...this.decisions.keys()]) {
      const entry = newPlan.entries.find((e) => e.targetId === id);
      if (!entry || entry.allocation == null) this.decisions.delete(id);
    }
    return this;
  }

  dispatch() {
    const issued = [];
    for (const entry of this.plan.entries) {
      if (entry.allocation == null) continue;
      if (entry.allocation.locked || this.decisions.get(entry.targetId) === 'approved') {
        issued.push({
          targetId: entry.targetId,
          slotId: entry.allocation.slotId,
          stationId: entry.allocation.stationId,
          startSec: entry.allocation.startSec,
          endSec: entry.allocation.endSec,
          locked: entry.allocation.locked,
        });
      }
    }
    // Deterministic order: station, then start, then target.
    issued.sort((a, b) =>
      a.stationId < b.stationId ? -1 : a.stationId > b.stationId ? 1 : a.startSec - b.startSec || (a.targetId < b.targetId ? -1 : 1),
    );
    return issued;
  }
}

// ---------------------------------------------------------------------------
// One-call convenience
// ---------------------------------------------------------------------------

export function planRetake({ targets, volumes, slots, locks = [] }) {
  const filtered = quarantineStale(volumes, locks);
  const aggregated = aggregateVolumes(filtered.volumes, new Map(targets.map((t) => [t.id, t])));
  const ledger = buildLedger(targets, aggregated);
  const plan = buildPlan(targets, ledger, slots, locks);
  return { plan, ledger, quarantined: filtered.quarantined };
}
