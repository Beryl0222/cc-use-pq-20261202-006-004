import {
  bounds, finite, identifier, integer, maxRows, object, sequence, strict, unique, InputError,
} from './contract.js';
import type { Camera, CameraScan, SensorRow, Setup, Strip, TruthMark } from './contract.js';

const largestTick = 1_000_000_000_000;

function readRow(input: unknown, field: string, camera: Camera): SensorRow {
  const data = object(input, field);
  strict(data, field, ['tick', 'counts', 'hidden']);
  const width = camera.columns.length;
  const hidden = unique(
    sequence(data.hidden ?? [], field + '.hidden', 0, width, (v, f) => integer(v, f, 0, width - 1)),
    index => index,
    field + '.hidden',
  ).sort((a, b) => a - b);
  return {
    tick: integer(data.tick, field + '.tick', -largestTick, largestTick),
    counts: sequence(data.counts, field + '.counts', width, width, (v, f) => integer(v, f, 0, 65535)),
    hidden,
  };
}

function readScan(input: unknown, field: string, setup: Setup): CameraScan {
  const data = object(input, field);
  strict(data, field, ['camera', 'exposure', 'rows']);
  const cameraId = identifier(data.camera, field + '.camera');
  const camera = setup.cameras.find(value => value.id === cameraId);
  if (!camera) {
    throw new InputError(field + '.camera', '相机没有标定');
  }
  const rows = unique(
    sequence(data.rows, field + '.rows', 0, maxRows * 2, (v, f) => readRow(v, f, camera)),
    row => row.tick,
    field + '.rows',
  ).sort((a, b) => a.tick - b.tick);
  return {
    camera: cameraId,
    exposure: finite(data.exposure, field + '.exposure', 0.01, 100),
    rows,
  };
}

function readTruth(input: unknown, field: string, setup: Setup, rows: number): TruthMark {
  const data = object(input, field);
  strict(data, field, ['id', 'filter', 'x', 'y', 'minimumOverlap']);
  const filter = identifier(data.filter, field + '.filter');
  if (!setup.filters.some(value => value.name === filter)) {
    throw new InputError(field + '.filter', '没有这一响应类型');
  }
  return {
    id: identifier(data.id, field + '.id'),
    filter,
    x: bounds(data.x, field + '.x', 0, setup.width),
    y: bounds(data.y, field + '.y', 0, rows),
    minimumOverlap: finite(data.minimumOverlap, field + '.minimumOverlap', 0.01, 1),
  };
}

export function setupReference(input: unknown): string {
  return identifier(object(input, 'strip').setup, 'strip.setup');
}

export function readStrip(input: unknown, setup: Setup): Strip {
  const data = object(input, 'strip');
  strict(data, 'strip', ['id', 'setup', 'firstTick', 'rows', 'scans', 'truth']);
  if (data.setup !== setup.id) {
    throw new InputError('strip.setup', '片段与标定不匹配');
  }
  const rows = integer(data.rows, 'strip.rows', 1, setup.maximumRows);
  const firstTick = integer(data.firstTick, 'strip.firstTick', -largestTick, largestTick);
  if (firstTick + rows * setup.stride > largestTick) {
    throw new InputError('strip.rows', '最后一个网格边界超出编码计数范围');
  }
  const scans = unique(
    sequence(data.scans, 'strip.scans', 1, setup.cameras.length, (value, field) => readScan(value, field, setup)),
    scan => scan.camera,
    'strip.scans',
  ).sort((a, b) => a.camera.localeCompare(b.camera, 'en'));
  const truth = unique(
    sequence(data.truth ?? [], 'strip.truth', 0, 256, (value, field) => readTruth(value, field, setup, rows)),
    mark => mark.id,
    'strip.truth',
  ).sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return { id: identifier(data.id, 'strip.id'), setup: setup.id, firstTick, rows, scans, truth };
}
