import {
  boolean, finite, identifier, integer, maxColumns, maxPixels, maxRows,
  object, sequence, strict, unique, InputError,
} from './contract.js';
import type { Camera, Column, Filter, Setup } from './contract.js';

function readColumn(value: unknown, field: string): Column {
  const column = object(value, field);
  strict(column, field, ['dark', 'flat', 'variance', 'enabled']);
  const dark = finite(column.dark, field + '.dark', 0, 65535);
  const flat = finite(column.flat, field + '.flat', 0, 65535);
  if (flat - dark < 1) {
    throw new InputError(field, '平场与暗场必须相差至少一个计数');
  }
  return {
    dark,
    flat,
    variance: finite(column.variance, field + '.variance', 1e-6, 1e8),
    enabled: boolean(column.enabled, field + '.enabled'),
  };
}

function readCamera(value: unknown, field: string): Camera {
  const camera = object(value, field);
  strict(camera, field, ['id', 'view', 'columns', 'xOffset', 'xPitch', 'yOffset', 'floor', 'ceiling', 'trust']);
  const view = camera.view;
  if (view !== 'direct' && view !== 'oblique') {
    throw new InputError(field + '.view', '应为 direct 或 oblique');
  }
  const floor = integer(camera.floor, field + '.floor', 0, 65534);
  const ceiling = integer(camera.ceiling, field + '.ceiling', 1, 65535);
  if (ceiling <= floor + 1) {
    throw new InputError(field, '读出上下限必须保留有效计数');
  }
  return {
    id: identifier(camera.id, field + '.id'),
    view,
    columns: sequence(camera.columns, field + '.columns', 1, maxColumns, readColumn),
    xOffset: finite(camera.xOffset, field + '.xOffset', -2 * maxColumns, 2 * maxColumns),
    xPitch: finite(camera.xPitch, field + '.xPitch', 0.125, 8),
    yOffset: finite(camera.yOffset, field + '.yOffset', -1e6, 1e6),
    floor,
    ceiling,
    trust: finite(camera.trust, field + '.trust', 0.01, 10),
  };
}

function kernel(value: unknown, field: string): number[] {
  const taps = sequence(value, field, 1, 31, (v, f) => finite(v, f, 0, 100));
  if (taps.length % 2 === 0 || !taps.some(tap => tap > 0)) {
    throw new InputError(field, '卷积权重应为奇数个且至少一个为正');
  }
  const sum = taps.reduce((a, b) => a + b, 0);
  return Math.abs(sum - 1) < 1e-12 ? taps : taps.map(tap => tap / sum);
}

function readFilter(value: unknown, field: string): Filter {
  const filter = object(value, field);
  strict(filter, field, [
    'name', 'horizontal', 'vertical', 'direction', 'minimumSupport', 'weak', 'strong', 'minimumPixels',
  ]);
  const direction = filter.direction;
  if (direction !== 'bright' && direction !== 'dark') {
    throw new InputError(field + '.direction', '应为 bright 或 dark');
  }
  const weak = finite(filter.weak, field + '.weak', 0.01, 1000);
  const strong = finite(filter.strong, field + '.strong', weak, 1000);
  return {
    name: identifier(filter.name, field + '.name'),
    horizontal: kernel(filter.horizontal, field + '.horizontal'),
    vertical: kernel(filter.vertical, field + '.vertical'),
    direction,
    weak,
    strong,
    minimumSupport: finite(filter.minimumSupport, field + '.minimumSupport', 0.01, 1),
    minimumPixels: integer(filter.minimumPixels, field + '.minimumPixels', 1, maxPixels),
  };
}

export function readSetup(input: unknown): Setup {
  const data = object(input, 'setup');
  strict(data, 'setup', ['id', 'width', 'stride', 'maximumRows', 'cameras', 'background', 'fusion', 'filters']);
  const width = integer(data.width, 'setup.width', 1, maxColumns);
  const maximumRows = integer(data.maximumRows, 'setup.maximumRows', 1, maxRows);
  if (width * maximumRows > maxPixels) {
    throw new InputError('setup', '网格超出计算容量');
  }
  const background = object(data.background, 'setup.background');
  strict(background, 'setup.background', ['radius', 'minimumPeers', 'varianceFloor', 'trimFraction']);
  const radius = integer(background.radius, 'setup.background.radius', 1, 40);
  const fusion = object(data.fusion, 'setup.fusion');
  strict(fusion, 'setup.fusion', ['disagreement', 'maximumWeight', 'minimumCoverage']);
  const cameras = unique(sequence(data.cameras, 'setup.cameras', 1, 8, readCamera), camera => camera.id, 'setup.cameras');
  for (const camera of cameras) {
    const last = camera.xOffset + camera.columns.length * camera.xPitch;
    if (last <= 0 || camera.xOffset >= width) {
      throw new InputError('setup.cameras.' + camera.id, '相机与横向网格无交集');
    }
  }
  return {
    id: identifier(data.id, 'setup.id'),
    width,
    maximumRows,
    stride: integer(data.stride, 'setup.stride', 1, 1_000_000),
    cameras: cameras.sort((a, b) => a.id.localeCompare(b.id, 'en')),
    background: {
      radius,
      minimumPeers: integer(background.minimumPeers, 'setup.background.minimumPeers', 1, radius * 2),
      varianceFloor: finite(background.varianceFloor, 'setup.background.varianceFloor', 1e-9, 1),
      trimFraction: finite(background.trimFraction, 'setup.background.trimFraction', 0, 0.45),
    },
    fusion: {
      disagreement: finite(fusion.disagreement, 'setup.fusion.disagreement', 1e-6, 25),
      maximumWeight: finite(fusion.maximumWeight, 'setup.fusion.maximumWeight', 0.01, 1e8),
      minimumCoverage: finite(fusion.minimumCoverage, 'setup.fusion.minimumCoverage', 0.01, 1),
    },
    filters: unique(sequence(data.filters, 'setup.filters', 1, 8, readFilter), filter => filter.name, 'setup.filters')
      .sort((a, b) => a.name.localeCompare(b.name, 'en')),
  };
}
