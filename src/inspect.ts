import type { Setup, Strip } from './contract.js';
import { InputError, integer, object, strict } from './contract.js';
import { calibrate } from './calibration.js';
import { registerScan } from './projection.js';
import { fuse } from './fusion.js';
import { residual } from './background.js';
import { response } from './response.js';
import { labelRegions } from './regions.js';
import { measure } from './metrics.js';
import { point, summarize, Reason } from './field.js';
import type { Field } from './field.js';

export interface Stage {
  field: Field;
  unit: 'intensity' | 'residual';
  score?: Float64Array;
  peers?: Uint8Array;
}

function seamProfile(
  direct: Field, oblique: Field, consensus: Field,
) {
  const columns = [];
  for (let x = 0; x < consensus.width; x++) {
    let directOnly = 0;
    let obliqueOnly = 0;
    let agreed = 0;
    let disputed = 0;
    let unavailable = 0;
    let changes = 0;
    let mask = 0;
    let activeRun = 0;
    let longestGap = 0;
    for (let y = 0; y < consensus.rows; y++) {
      const i = y * consensus.width + x;
      if (!consensus.available[i]) {
        activeRun++;
        longestGap = Math.max(longestGap, activeRun);
        if (consensus.reason[i] & Reason.Disagreement) disputed++;
        else unavailable++;
        mask = 0;
      } else {
        activeRun = 0;
        if (direct.available[i] && oblique.available[i]) agreed++;
        else if (direct.available[i]) directOnly++;
        else obliqueOnly++;
        if (mask && mask !== consensus.cameras[i]) changes++;
        mask = consensus.cameras[i];
      }
    }
    columns.push({ x, directOnly, obliqueOnly, agreed, disputed, unavailable, changes, longestGap });
  }
  return columns;
}

export function inspect(setup: Setup, strip: Strip) {
  if (setup.id !== strip.setup) throw new InputError('strip.setup', '片段与标定不匹配');
  const calibrated = setup.cameras.flatMap((camera, index) => {
    const scan = strip.scans.find(item => item.camera === camera.id);
    if (!scan) return [];
    const counts = calibrate(camera, scan);
    const aligned = registerScan(counts, setup, strip, 1 << index);
    return [{ counts, aligned }];
  });
  const fusion = fuse(calibrated.map(item => item.aligned), setup, strip);
  const difference = residual(fusion.consensus, setup.background);
  const stages = new Map<string, Stage>();
  for (const { aligned } of calibrated) {
    stages.set('camera:' + aligned.id, { field: aligned.field, unit: 'intensity' });
  }
  stages.set('direct', { field: fusion.views.direct, unit: 'intensity' });
  stages.set('oblique', { field: fusion.views.oblique, unit: 'intensity' });
  stages.set('consensus', { field: fusion.consensus, unit: 'intensity' });
  stages.set('background', { field: difference.base, unit: 'intensity', peers: difference.peerCounts });
  stages.set('residual', { field: difference.value, unit: 'residual', peers: difference.peerCounts });
  const responses = setup.filters.map(filter => {
    const result = response(difference.value, filter);
    stages.set('response:' + filter.name, { field: result.field, unit: 'residual', score: result.standardized });
    const regions = labelRegions(result);
    return {
      name: filter.name,
      direction: filter.direction,
      regions,
      measurement: measure(result, regions, strip.truth),
    };
  });
  const report = {
    setup: setup.id,
    strip: strip.id,
    grid: { width: setup.width, rows: strip.rows, firstTick: strip.firstTick, stride: setup.stride },
    cameraBits: setup.cameras.map((camera, index) => ({ id: camera.id, view: camera.view, bit: 1 << index })),
    cameras: calibrated.map(({ counts, aligned }) => ({
      id: aligned.id, calibration: counts.stats, registration: aligned.geometry,
    })),
    opticalAgreement: {
      paired: fusion.paired,
      disputed: fusion.conflicting,
      columns: seamProfile(fusion.views.direct, fusion.views.oblique, fusion.consensus),
    },
    stages: [...stages].map(([name, entry]) => ({ name, ...summarize(entry.field) })),
    responses,
  };
  return { report, stages };
}

export type Inspection = ReturnType<typeof inspect>;
export type Report = Inspection['report'];

export interface Window {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function readWindow(raw: unknown, shape: { width: number; rows: number }): Window {
  const data = object(raw, 'window');
  strict(data, 'window', ['left', 'top', 'width', 'height']);
  const left = integer(data.left, 'window.left', 0, shape.width - 1);
  const top = integer(data.top, 'window.top', 0, shape.rows - 1);
  const width = integer(data.width, 'window.width', 1, shape.width - left);
  const height = integer(data.height, 'window.height', 1, shape.rows - top);
  if (width * height > 4096) throw new InputError('window', '单次最多查看 4096 个像素');
  return { left, top, width, height };
}

export function tile(result: Inspection, name: string, rawWindow: unknown) {
  const stage = result.stages.get(name);
  if (!stage) throw new InputError('stage', '没有这一计算阶段');
  const { field } = stage;
  const window = readWindow(rawWindow, field);
  const rows = [];
  for (let y = window.top; y < window.top + window.height; y++) {
    const cells = [];
    for (let x = window.left; x < window.left + window.width; x++) {
      const i = y * field.width + x;
      cells.push({
        ...point(field, x, y),
        tick: result.report.grid.firstTick + y * result.report.grid.stride,
        score: field.available[i] ? stage.score?.[i] ?? null : null,
        backgroundPeers: stage.peers?.[i] ?? null,
      });
    }
    rows.push(cells);
  }
  return { stage: name, unit: stage.unit, window, rows };
}
