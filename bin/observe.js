#!/usr/bin/env node
// Command-line entry point for the low-light review window.

import {
  blindBandSpec,
  halfBrightnessSpec,
  retestSpec,
  retestRound2Spec,
  buildFromSpec,
} from '../src/fixtures.js';
import { review, compareSegmentations, drops, attribute } from '../src/review.js';
import { roundOne, roundTwo } from '../src/retest.js';
import { smallNight, sliceIntoVolumes } from '../src/retake-fixtures.js';
import { planRetake, SignoffSession } from '../src/retake.js';

const FIXTURES = {
  blindband: blindBandSpec,
  half: halfBrightnessSpec,
  retest: retestSpec,
  retest2: retestRound2Spec,
};

function parseSegment(args) {
  if (args.segment == null) return null;
  const n = Number(args.segment);
  if (Number.isFinite(n) && n > 0) return n;
  if (args.segment === 'varied') {
    const lengths = (args.lengths ?? '0.5,3,12.5,1,7,45').split(',').map(Number);
    return { mode: 'varied', lengths };
  }
  throw new Error(`bad --segment ${args.segment}`);
}

function fmtPct(x) {
  return `${(x * 100).toFixed(3)}%`;
}

function printReview(r) {
  console.log(`ledger  A=${r.ledger.refRateA.toFixed(2)}  B=${r.ledger.refRateB.toFixed(2)}  (${r.ledger.source})`);
  for (const x of r.reports) {
    const relA = Number.isFinite(x.relA) ? fmtPct(x.relA) : 'n/a';
    console.log(
      `${x.id.padEnd(4)} ${x.kind.padEnd(7)} ${x.status.padEnd(14)} ` +
        `rawA=${x.rawA.toFixed(1)} effExp=${x.effExp.toFixed(3)}s ` +
        `rateA=${Number.isFinite(x.rateA) ? x.rateA.toFixed(2) : 'n/a'} dA=${relA} ranges=${x.ranges.join('/')}`,
    );
    for (const reason of x.reasons) console.log(`     - ${reason}`);
  }
  console.log(`release: ${r.release.join(', ') || '(none)'}`);
  console.log(`pending: ${r.pending.join(', ') || '(none)'}`);
}

function load(opts) {
  const fn = FIXTURES[opts.fixture];
  if (!fn) throw new Error(`unknown fixture ${opts.fixture}; one of ${Object.keys(FIXTURES).join(', ')}`);
  return buildFromSpec(fn());
}

function main(argv) {
  const args = { fixture: 'blindband', segment: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture') args.fixture = argv[++i];
    else if (a === '--segment') args.segment = argv[++i];
    else if (a === '--lengths') args.lengths = argv[++i];
    else if (a === '--signoff') args.signoff = argv[++i];
    else rest.push(a);
  }
  const cmd = rest[0] ?? 'review';
  const segment = parseSegment(args);
  const rec = load(args);

  if (cmd === 'review') {
    printReview(review({ rec, segment: segment ?? 7.5 }));
    return;
  }
  if (cmd === 'qc') {
    const base = segment ?? { mode: 'varied', lengths: [0.5, 3, 12.5, 1, 7, 45] };
    const other = { mode: 'varied', lengths: [9.3, 0.02, 120, 2] };
    const cmp = compareSegmentations(rec, base, other);
    console.log(`partition-invariant: ${cmp.invariant}  worstRel=${fmtPct(cmp.worstRel)}  releaseSame=${cmp.releaseSame}`);
    console.log(`release A: ${cmp.releaseA.join(', ')}`);
    console.log(`release B: ${cmp.releaseB.join(', ')}`);
    return;
  }
  if (cmd === 'drop') {
    const d = drops(rec, segment ?? { mode: 'varied', lengths: [0.02, 0.5, 3, 7] });
    for (const x of d) {
      const hot = x.hotShortSegments.length;
      console.log(
        `${x.gate.padEnd(4)} fullDrop=${fmtPct(x.fullDrop)} robustDrop=${fmtPct(x.drop)} ` +
          `fullRate=${x.fullRateA.toFixed(2)} robustRate=${x.robustRateA.toFixed(2)} hotShort=${hot}`,
      );
    }
    return;
  }
  if (cmd === 'attribute') {
    const id = rest[1];
    if (!id) throw new Error('attribute needs a gate id');
    const a = attribute(rec, segment ?? { mode: 'varied', lengths: [0.02, 2] }, id);
    console.log(`${id} window=${a.window.join('..')} covered=${a.coveredExp.toFixed(4)} gateExp=${a.gateExp.toFixed(4)} consistent=${a.consistent} allWithin=${a.allWithinWindow}`);
    for (const e of a.evidence) {
      console.log(`  seg ${e.seg} span=${e.span[0].toFixed(3)}..${e.span[1].toFixed(3)} exp=${e.effExp.toFixed(4)} refA=${e.refA.toFixed(1)}`);
    }
    return;
  }
  if (cmd === 'verify') {
    if (args.fixture !== 'retest' && args.fixture !== 'retest2') {
      throw new Error('verify runs on the retest fixtures: --fixture retest');
    }
    const s = segment ?? { mode: 'varied', lengths: [0.02, 2] };
    const r1 = roundOne(buildFromSpec(retestSpec()), s);
    console.log('--- round 1 ---');
    printReview({ ...r1, ledger: r1.ledger });
    const r2 = roundTwo(r1, buildFromSpec(retestRound2Spec()), s);
    console.log('--- round 2 (supplemental flash applied) ---');
    console.log(`affected: ${r2.affected.join(', ')}`);
    console.log(`newly released: ${r2.newlyReleased.join(', ') || '(none)'}`);
    console.log(`unaffected stable: ${r2.unaffectedStable}`);
    console.log(`release: ${r2.release.join(', ')}`);
    console.log(`pending: ${r2.pending.join(', ') || '(none)'}`);
    return;
  }
  if (cmd === 'retake') {
    const night = smallNight();
    const lengths = args.lengths ? args.lengths.split(',').map(Number) : [4, 9, 6];
    const volumes = sliceIntoVolumes(night.flat, lengths);
    const { plan, ledger, quarantined } = planRetake({
      targets: night.targets,
      volumes,
      slots: night.slots,
      locks: night.locks,
    });
    console.log(`retake candidates (rank order): ${plan.ranked.join(', ') || '(none)'}`);
    console.log(`quarantined stale rows: ${quarantined.length}`);
    for (const e of plan.entries) {
      const ev = e.evidence;
      const [lo, hi] = ev.remainInterval;
      const slot = e.allocation
        ? `${e.allocation.slotId}@${e.allocation.stationId}${e.allocation.locked ? ' [LOCKED]' : ''}`
        : `UNSEATED (${e.unassignedReason})`;
      console.log(
        `${e.targetId.padEnd(4)} ${e.kind.padEnd(7)} ` +
          `effExp=${ev.effExp.toFixed(2)}s need=${ev.remainSec.toFixed(2)}s ` +
          `remain95=[${Number.isFinite(lo) ? lo.toFixed(2) : 'n/a'},${Number.isFinite(hi) ? hi.toFixed(2) : 'n/a'}] ` +
          `vols=${ev.volumes}${ev.suspicious ? ' SUSPECT-NARROW' : ''} -> ${slot}`,
      );
      for (const v of ev.volumeExposure) {
        console.log(`     volume ${v.volume}: exp=${v.exp.toFixed(2)}s counts=${v.counts.toFixed(1)}`);
      }
    }
    const controls = night.targets.filter((t) => t.kind === 'control').map((t) => t.id);
    console.log(`dark controls excluded: ${controls.join(', ')}`);
    if (args.signoff) {
      const session = new SignoffSession(plan);
      for (const token of args.signoff.split(',')) {
        const [id, decision] = token.split(':');
        session.decide(id, decision);
      }
      console.log('dispatch:', JSON.stringify(session.dispatch()));
    }
    return;
  }
  throw new Error(`unknown command ${cmd}; review|qc|drop|attribute|verify|retake`);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}
