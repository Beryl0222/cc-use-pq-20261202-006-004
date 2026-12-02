import assert from 'node:assert/strict';
import test from 'node:test';
import type { Filter, TruthMark } from '../src/contract.js';
import type { Field } from '../src/field.js';
import { createField, point, Reason, writeSample } from '../src/field.js';
import { fuse } from '../src/fusion.js';
import { fitBackground, residual } from '../src/background.js';
import { response } from '../src/response.js';
import { intersection, labelRegions } from '../src/regions.js';
import { measure } from '../src/metrics.js';
import { configuration, material } from './fixtures.js';

function near(left: number, right: number) {
  assert.ok(Math.abs(left - right) < 1e-10, left + ' ≠ ' + right);
}

test('camera trust and capped weight affect the view and not the equally weighted consensus', () => {
  const setup = configuration();
  setup.width = 4;
  setup.fusion.maximumWeight = 4;
  setup.fusion.minimumCoverage = 0.4;
  setup.fusion.disagreement = 0.18;
  const shape = { ...material(), rows: 1 };
  const a = createField(4, 1);
  const b = createField(4, 1);
  const c = createField(4, 1);
  writeSample(a, 0, 0.3, 0.1, 1, 1);
  writeSample(b, 0, 0.5, 0.25, 0.5, 2);
  writeSample(c, 0, 0.5, 0.2, 0.75, 4);
  writeSample(a, 1, 0.05, 0.1, 1, 1);
  writeSample(c, 1, 0.6, 0.1, 1, 4);
  writeSample(a, 2, 0.4, 0.1, 0.25, 1);
  writeSample(c, 3, 0.4, 0.3, 1, 4);
  a.reason[3] = Reason.Hidden;
  const geometry = { maximumHorizontalLoad: 1, maximumVerticalLoad: 1 };
  const result = fuse([
    { id: 'A', view: 'direct', trust: 1, field: a, geometry },
    { id: 'B', view: 'direct', trust: 0.5, field: b, geometry },
    { id: 'C', view: 'oblique', trust: 1, field: c, geometry },
  ], setup, shape);
  const direct = point(result.views.direct, 0, 0);
  near(direct.value!, 0.34);
  near(direct.variance!, (16 * 0.1 + 0.25) / 25);
  assert.equal(direct.cameraMask, 3);
  assert.equal(result.views.direct.paired[0], 1);
  const joint = point(result.consensus, 0, 0);
  near(joint.value!, 0.42);
  near(joint.variance!, (direct.variance! + 0.2) / 4);
  assert.equal(joint.coverage, 0.75);
  assert.equal(joint.cameraMask, 7);
  assert.equal(point(result.consensus, 1, 0).value, null);
  assert.ok(point(result.consensus, 1, 0).reason & Reason.Disagreement);
  assert.ok(point(result.consensus, 2, 0).reason & Reason.Coverage);
  assert.equal(point(result.consensus, 2, 0).value, null);
  near(point(result.consensus, 3, 0).value!, 0.4);
  assert.ok(point(result.consensus, 3, 0).reason & Reason.Hidden);
  assert.equal(result.conflicting, 1);
  assert.equal(result.paired, 1);
});

test('trimmed background excludes target, incorporates coverage, and leaves insufficient support unknown', () => {
  const options = { radius: 3, minimumPeers: 3, trimFraction: 0.4, varianceFloor: 0.01 };
  const field = createField(7, 1);
  const levels = [0, 1, 2, 30, 3, 6, 2];
  for (let i = 0; i < levels.length; i++) {
    writeSample(field, i, levels[i], 0.09, i === 2 ? 0.5 : 1, 1);
  }
  field.available[6] = 0;
  const result = residual(field, options);
  const base = point(result.base, 3, 0);
  const average = (1 + 0.5 * 2 + 3) / 2.5;
  const spread = ((1 - average) ** 2 + 0.5 * (2 - average) ** 2 + (3 - average) ** 2) / 2.5;
  near(base.value!, average);
  near(base.variance!, spread + (0.09 * 2.25) / (2.5 ** 2));
  near(base.coverage, 2.5 / 3);
  assert.equal(result.peerCounts[3], 3);
  near(point(result.value, 3, 0).value!, 30 - average);
  near(point(result.value, 3, 0).variance!, 0.09 + base.variance!);
  const edge = residual(field, { ...options, minimumPeers: 4 });
  assert.equal(point(edge.value, 0, 0).value, null);
  assert.ok(point(edge.value, 0, 0).reason & Reason.Background);
  assert.equal(point(result.value, 6, 0).value, null);
  assert.equal(fitBackground([{ value: 0, variance: 0, coverage: 0 }], { ...options, minimumPeers: 1 }), undefined);
});

const filter: Filter = {
  name: 'Bright', direction: 'bright', horizontal: [0.2, 0.3, 0.5], vertical: [0.25, 0.5, 0.25],
  minimumSupport: 0.35, weak: 2, strong: 4, minimumPixels: 1,
};

function naive(field: Field, x: number, y: number, spec: Filter) {
  const terms = [];
  for (const [j, v] of spec.vertical.entries()) {
    for (const [k, h] of spec.horizontal.entries()) {
      const xx = x + k - (spec.horizontal.length - 1) / 2;
      const yy = y + j - (spec.vertical.length - 1) / 2;
      if (xx < 0 || xx >= field.width || yy < 0 || yy >= field.rows) continue;
      const i = yy * field.width + xx;
      if (!field.available[i] || h === 0 || v === 0) continue;
      terms.push({
        w: h * v * field.coverage[i],
        value: field.values[i],
        variance: field.variance[i],
        mask: field.cameras[i],
      });
    }
  }
  const mass = terms.reduce((sum, item) => sum + item.w, 0);
  if (mass + 1e-12 < spec.minimumSupport || !field.available[y * field.width + x]) return { mass };
  const value = terms.reduce((sum, item) => sum + item.w * item.value, 0) / mass;
  const variance = terms.reduce((sum, item) => sum + item.w ** 2 * item.variance, 0) / mass ** 2;
  return { mass, value, variance, mask: terms.reduce((mask, item) => mask | item.mask, 0) };
}

test('separable moments match full 2D enumeration with asymmetric kernels and holes', () => {
  const field = createField(7, 6);
  for (let i = 0; i < field.values.length; i++) {
    if (i % 7 === 3 || i % 11 === 1) {
      field.reason[i] = Reason.Disagreement;
    } else {
      writeSample(field, i, ((i * 19) % 13 - 6) / 5, 0.01 * (1 + i % 5), (1 + i % 4) / 4, 1 << i % 3);
    }
  }
  for (const direction of ['bright', 'dark'] as const) {
    for (const horizontal of [filter.horizontal, [0, 1, 0]]) {
      const spec = { ...filter, direction, horizontal };
      const result = response(field, spec);
      for (let y = 0; y < field.rows; y++) {
        for (let x = 0; x < field.width; x++) {
          const expected = naive(field, x, y, spec);
          const cell = point(result.field, x, y);
          near(cell.coverage, expected.mass);
          if (expected.value === undefined) {
            assert.equal(cell.value, null);
            assert.ok(cell.reason & Reason.Filter);
            continue;
          }
          near(cell.value!, expected.value);
          near(cell.variance!, expected.variance!);
          assert.equal(cell.cameraMask, expected.mask);
          const sign = direction === 'dark' ? -1 : 1;
          near(result.standardized[y * field.width + x], sign * expected.value / Math.sqrt(expected.variance!));
        }
      }
    }
  }
});

function scores(pattern: number[][], spec = filter) {
  const field = createField(pattern[0].length, pattern.length);
  const standardized = new Float64Array(field.values.length);
  pattern.flat().forEach((value, i) => {
    if (value >= 0) writeSample(field, i, value, 1, 1, 1 << i % 2);
    standardized[i] = value;
  });
  return { field, standardized, filter: spec };
}

test('labels four-neighbor weak islands containing a strong seed and picks earliest equal peak', () => {
  const shape = scores([
    [4, 0, 2, 2, 0],
    [3, 4, 0, 0, 0],
    [0, 3, -1, 4, 0],
    [0, 0, 0, 0, 4],
  ]);
  const regions = labelRegions(shape);
  assert.deepEqual(regions.map(item => item.id), ['Bright-0', 'Bright-13', 'Bright-19']);
  const [first] = regions;
  assert.equal(first.pixels, 4);
  assert.equal(first.strongPixels, 2);
  assert.equal(first.cameraMask, 3);
  assert.deepEqual(first.peak, { x: 0, y: 0, score: 4 });
  assert.deepEqual(first.center, { x: 1, y: 1.5 });
  assert.equal(intersection(first, { x: [1, 2], y: [0, 2] }), 1);
  assert.equal(intersection(first, { x: [2, 5], y: [0, 4] }), 0);
  const larger = labelRegions({ ...shape, filter: { ...filter, minimumPixels: 2 } });
  assert.deepEqual(larger.map(item => item.id), ['Bright-0']);
});

test('truth matching reassigns one contested island and records unobservable separately', () => {
  const shape = scores([[5, 5, 0, 0, 4, -1, -1]]);
  const truth: TruthMark[] = [
    { id: 'A', filter: 'Bright', x: [0, 5], y: [0, 1], minimumOverlap: 0.2 },
    { id: 'B', filter: 'Bright', x: [0, 2], y: [0, 1], minimumOverlap: 1 },
    { id: 'C', filter: 'Bright', x: [5, 7], y: [0, 1], minimumOverlap: 0.5 },
    { id: 'D', filter: 'Bright', x: [2, 4], y: [0, 1], minimumOverlap: 0.5 },
  ];
  const regions = labelRegions(shape);
  const result = measure(shape, regions, truth);
  assert.deepEqual(result.marks.map(mark => [mark.status, mark.region]), [
    ['matched', 'Bright-4'], ['matched', 'Bright-0'], ['unobservable', null], ['missed', null],
  ]);
  assert.equal(result.observable, 3);
  assert.equal(result.recall, 2 / 3);
  assert.deepEqual(result.unmatchedRegions, []);
  const empty = measure(shape, regions, []);
  assert.equal(empty.recall, null);
  assert.deepEqual(empty.unmatchedRegions, ['Bright-0', 'Bright-4']);
});
