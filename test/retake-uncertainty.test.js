// Uncertainty tests: independent supplemental exposure must genuinely narrow
// the rate interval, and volumes that report spuriously narrow sigmas must be
// caught by the chi-square consistency guard.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  volumeColumns,
  aggregateVolumes,
  buildLedger,
  Z95,
} from '../src/retake.js';
import { overconfidentNight, buildNightRows, sliceIntoVolumes } from '../src/retake-fixtures.js';

function ledgerFor(targets, volumes) {
  const idx = new Map(targets.map((t) => [t.id, t]));
  return buildLedger(targets, aggregateVolumes(volumes, idx));
}

test('an independent equal-duration supplemental exposure narrows the uncertainty interval', () => {
  const targets = [{ id: 'A', kind: 'flash', rate: 100, tolerance: 0.05 }];
  const exposure = [{ targetId: 'A', dtSec: 4 }];
  const first = buildNightRows({ targets, volumes: [{ exposure }], seed: 5, dtSec: 0.5 });
  const second = buildNightRows({ targets, volumes: [{ exposure }], seed: 99, dtSec: 0.5 });

  const before = ledgerFor(targets, sliceIntoVolumes(first, [first.length]));
  const after = ledgerFor(targets, [
    { id: 0, rows: first },
    { id: 1, rows: second },
  ]);

  const widthBefore = before.get('A').rateInterval[1] - before.get('A').rateInterval[0];
  const widthAfter = after.get('A').rateInterval[1] - after.get('A').rateInterval[0];
  assert.ok(widthAfter < widthBefore, `interval must narrow: ${widthAfter} < ${widthBefore}`);

  // Two independent equal-exposure blocks: Poisson standard error halves, so
  // the 95% width should shrink by very close to sqrt(2).
  const ratio = widthAfter / widthBefore;
  assert.ok(Math.abs(ratio - 1 / Math.SQRT2) < 0.08, `ratio ${ratio} ~ 1/sqrt(2)`);
  assert.equal(after.get('A').effExp, before.get('A').effExp * 2);
});

test('the remaining-machine-time interval also narrows after supplementation', () => {
  const targets = [{ id: 'A', kind: 'flash', rate: 100, requiredExpSec: 40, tolerance: 0.05 }];
  const mk = (seed) => buildNightRows({ targets, volumes: [{ exposure: [{ targetId: 'A', dtSec: 4 }] }], seed, dtSec: 0.5 });
  const before = ledgerFor(targets, [{ rows: mk(5) }]);
  const after = ledgerFor(targets, [{ rows: mk(5) }, { rows: mk(17) }]);
  const wB = before.get('A').remainInterval[1] - before.get('A').remainInterval[0];
  const wA = after.get('A').remainInterval[1] - after.get('A').remainInterval[0];
  assert.ok(wA < wB);
  assert.ok(after.get('A').needExp < before.get('A').needExp);
});

test('a volume claiming spuriously narrow sigmas is flagged as suspicious', () => {
  const { targets, flat } = overconfidentNight();
  const vols = sliceIntoVolumes(flat, [8, 8, 8, 8, 8]);
  const ledger = ledgerFor(targets, vols);
  assert.equal(ledger.get('BAD').suspicious, true);
  assert.ok(ledger.get('BAD').chi2 > ledger.get('BAD').df);
  // The Birge inflation keeps the reported interval from being falsely tight.
  const bad = ledger.get('BAD');
  assert.ok(bad.birge > 1);
});

test('an internally consistent night is not flagged and keeps unit Birge ratio', () => {
  const { targets, flat } = overconfidentNight();
  const vols = sliceIntoVolumes(flat, [8, 8, 8, 8, 8]);
  const ledger = ledgerFor(targets, vols);
  assert.equal(ledger.get('OK').suspicious, false);
  assert.ok(ledger.get('OK').birge <= 1.0001);
});

test('the 95% interval covers a rate one true sigma inside its bounds', () => {
  const targets = [{ id: 'A', kind: 'flash', rate: 100, tolerance: 0.05 }];
  const rows = buildNightRows({
    targets,
    volumes: [{ exposure: [{ targetId: 'A', dtSec: 20 }] }],
    seed: 11,
    dtSec: 1,
  });
  const e = ledgerFor(targets, [{ rows }]).get('A');
  const [lo, hi] = e.rateInterval;
  assert.ok(lo < 100 && 100 < hi, `true rate inside [${lo}, ${hi}]`);
  assert.ok(Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0);
  // Width matches the Poisson 95% half-width Z95*sqrt(r/T).
  const expectedHalf = Z95 * Math.sqrt(e.rate / e.effExp);
  assert.ok(Math.abs((hi - lo) / 2 - expectedHalf) / expectedHalf < 0.1);
});

test('zero-exposure target reports full deficiency without NaN crashes', () => {
  const targets = [{ id: 'EMPTY', kind: 'flash', rate: 50, requiredExpSec: 10 }];
  const ledger = buildLedger(targets, aggregateVolumes([{ rows: [] }], new Map(targets.map((t) => [t.id, t]))));
  const e = ledger.get('EMPTY');
  assert.equal(e.effExp, 0);
  assert.equal(e.deficient, true);
  assert.equal(e.remainSec, 10);
  assert.equal(e.suspicious, false);
});
