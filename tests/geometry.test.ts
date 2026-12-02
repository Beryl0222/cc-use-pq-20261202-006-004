import test from 'node:test';
import assert from 'node:assert/strict';
import { createField, point, Reason, summarize, writeSample } from '../src/field.js';
import { calibrate } from '../src/calibration.js';
import { projectAxis, registerScan } from '../src/projection.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { camera, configuration, material } from './fixtures.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, actual + ' ≠ ' + expected);
}

test('dark and flat counts, exposure and floor/ceiling are independent inputs', () => {
  const sensor = camera('D', 'direct', 5);
  sensor.yOffset = -2.25;
  sensor.columns[2].enabled = false;
  const data = calibrate(sensor, {
    camera: 'D', exposure: 2,
    rows: [
      { tick: 100, counts: [1100, 10, 5100, 70, 200], hidden: [2, 4] },
      { tick: 102, counts: [2100, 1100, 3200, 450, 1200], hidden: [] },
    ],
  });
  const [a, b] = data.rows;
  close(a.start, 97.75);
  close(b.start, 99.75);
  close(a.values[0], 0.25);
  close(a.variance[0], 1001 / (4000 ** 2));
  close(a.values[3], -30 / 4000);
  close(a.variance[3], 1 / (4000 ** 2));
  assert.equal(a.reason[1], Reason.TooDark);
  assert.equal(a.reason[2], Reason.Disabled | Reason.Hidden | Reason.Saturated);
  assert.equal(a.reason[4], Reason.Hidden);
  assert.equal(a.values[4], 0);
  assert.equal(b.reason[2], Reason.Disabled);
  assert.deepEqual(data.stats, { input: 10, usable: 6, disabled: 2, hidden: 2, clippedLow: 1, clippedHigh: 1 });
  assert.throws(() => calibrate(sensor, { camera: 'other', exposure: 2, rows: [] }), /不一致/);
});

test('axis projection agrees with enumerating every interval over clipped cut positions', () => {
  const starts = [-12, -3.5, -1.75, 0, 0.5, 2, 3, 8, 15.2, 77];
  for (const width of [0.125, 0.5, 1, 1.25, 2, 6, 14]) {
    for (const origin of [-3, -0.25, 0, 1, 5.5]) {
      for (const spacing of [0.5, 1, 3]) {
        const buckets = Array.from({ length: 8 }, (_, i) => {
          const left = origin + spacing * i;
          const right = origin + spacing * (i + 1);
          return starts.flatMap((start, index) => {
            const mass = (Math.min(right, start + width) - Math.max(left, start)) / spacing;
            return mass > 0 ? [{ index, mass }] : [];
          });
        });
        const actual = projectAxis(starts, width, origin, spacing, 8);
        for (let i = 0; i < buckets.length; i++) {
          const expected = buckets[i];
          assert.deepEqual(actual.buckets[i].map(item => item.index), expected.map(item => item.index));
          expected.forEach((item, j) => close(item.mass, actual.buckets[i][j].mass));
        }
        assert.equal(actual.maximumLoad, Math.max(...buckets.map(bucket => bucket.length)));
      }
    }
  }
});

test('register assigns quarter overlap, renormalizes missing counts, and preserves reasons', () => {
  const setup = configuration();
  setup.stride = 4;
  setup.width = 4;
  const sensor = camera('Mini', 'direct', 3);
  sensor.xOffset = -0.5;
  sensor.yOffset = 2;
  const source = calibrate(sensor, {
    camera: 'Mini', exposure: 1,
    rows: [
      { tick: 0, counts: [1100, 1300, 1500], hidden: [1] },
      { tick: 4, counts: [900, 1100, 1300], hidden: [] },
    ],
  });
  const shape = { id: 'S', setup: setup.id, firstTick: 0, rows: 4, scans: [], truth: [] };
  const aligned = registerScan(source, setup, shape, 4);
  const a = point(aligned.field, 0, 0);
  assert.equal(a.reason, Reason.Hidden);
  assert.equal(a.cameraMask, 4);
  close(a.coverage, 0.25);
  close(a.value!, 0.5);
  close(a.variance!, 1001 / 4e6);
  const b = point(aligned.field, 0, 1);
  assert.equal(b.reason, Reason.Hidden);
  close(b.coverage, 0.75);
  close(b.value!, (0.5 + 0.4 + 0.5) / 3);
  close(b.variance!, (1001 + 801 + 1001) / (9 * 4e6));
  const end = point(aligned.field, 3, 1);
  assert.equal(end.value, null);
  assert.equal(end.variance, null);
  assert.equal(end.reason, Reason.Gap);
  assert.equal(aligned.geometry.maximumHorizontalLoad, 2);
  assert.equal(aligned.geometry.maximumVerticalLoad, 2);
});

test('mask reasons and availability describe different dimensions', () => {
  const field = createField(2, 2);
  writeSample(field, 1, 0, 0.5, 0.25, 2, Reason.Hidden);
  writeSample(field, 3, 3, 1, 0.5, 6);
  field.reason[0] = Reason.Hidden | Reason.Disagreement;
  field.reason[2] = Reason.Disagreement;
  field.coverage[0] = 0.25;
  assert.equal(point(field, 1, 0).value, 0);
  assert.equal(point(field, 0, 0).value, null);
  assert.throws(() => point(field, 0, -1), /超出/);
  assert.throws(() => point(field, 0.5, 1), /超出/);
  const info = summarize(field);
  assert.equal(info.available, 2);
  assert.equal(info.meanCoverage, 0.25);
  assert.equal(info.reasonCounts.hidden, 2);
  assert.equal(info.reasonCounts.disagreement, 2);
});

test('setup rejects oversized grid, invalid calibration and non-identical filter names', () => {
  const setup = configuration();
  assert.throws(() => readSetup({ ...setup, width: 512, maximumRows: 512 }), /容量/);
  const columns = [{ ...setup.cameras[0].columns[0], flat: 100 }];
  const invalid = { ...setup.cameras[0], columns };
  assert.throws(() => readSetup({ ...setup, cameras: [invalid] }), /平场/);
  assert.throws(() => readSetup({ ...setup, cameras: [setup.cameras[0], setup.cameras[0]] }), /重复/);
  assert.throws(() => readSetup({ ...setup, filters: [{ ...setup.filters[0], horizontal: [0, 0, 0] }] }), /权重/);
  assert.throws(() => readSetup({ ...setup, cameras: [{ ...setup.cameras[0], xOffset: 17 }] }), /无交集/);
  assert.throws(() => readSetup({ ...setup, stride: '10' }), /有限数/);
  const valid = readSetup({ ...setup, filters: [{ ...setup.filters[0], horizontal: [2, 4, 2] }] });
  assert.deepEqual(valid.filters[0].horizontal, [0.25, 0.5, 0.25]);
  assert.deepEqual(readSetup(valid), valid);
});

test('strip canonicalizes input order but rejects duplicate ticks, cameras, and missing values', () => {
  const setup = readSetup(configuration());
  const raw = material();
  const direct = raw.scans[0];
  const oblique = raw.scans[1];
  const canonical = readStrip(raw, setup);
  const reverse = readStrip({
    ...raw, scans: [...raw.scans].reverse().map(scan => ({ ...scan, rows: [...scan.rows].reverse() })),
    truth: [...raw.truth].reverse(),
  }, setup);
  assert.deepEqual(canonical, reverse);
  assert.throws(() => readStrip({ ...raw, scans: [direct, direct] }, setup), /重复/);
  const rows = [...direct.rows, direct.rows[0]];
  assert.throws(() => readStrip({ ...raw, scans: [{ ...direct, rows }] }, setup), /重复/);
  assert.throws(() => readStrip({ ...raw, setup: 'Different' }, setup), /不匹配/);
  assert.throws(() => readStrip({ ...raw, firstTick: 1e12 - 1 }, setup), /边界超出/);
  assert.throws(() => readStrip({ ...raw, scans: [{ ...oblique, camera: 'None' }] }, setup), /没有标定/);
  assert.throws(() => readStrip({ ...raw, truth: [{ ...raw.truth[0], x: [6, 6] }] }, setup), /非空/);
  assert.throws(() => readStrip({ ...raw, truth: [{ ...raw.truth[0], y: [2, 11] }] }, setup), /有限数/);
  assert.throws(() => readStrip({ ...raw, truth: [{ ...raw.truth[0], filter: 'Other' }] }, setup), /响应类型/);
});
