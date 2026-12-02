export type Direction = 'bright' | 'dark';
export type View = 'direct' | 'oblique';

export interface Column {
  dark: number;
  flat: number;
  variance: number;
  enabled: boolean;
}

export interface Camera {
  id: string;
  view: View;
  columns: Column[];
  xOffset: number;
  xPitch: number;
  yOffset: number;
  floor: number;
  ceiling: number;
  trust: number;
}

export interface Filter {
  name: string;
  horizontal: number[];
  vertical: number[];
  direction: Direction;
  minimumSupport: number;
  weak: number;
  strong: number;
  minimumPixels: number;
}

export interface Setup {
  id: string;
  width: number;
  stride: number;
  maximumRows: number;
  cameras: Camera[];
  background: {
    radius: number;
    minimumPeers: number;
    varianceFloor: number;
    trimFraction: number;
  };
  fusion: {
    disagreement: number;
    maximumWeight: number;
    minimumCoverage: number;
  };
  filters: Filter[];
}

export interface SensorRow {
  tick: number;
  counts: number[];
  hidden: number[];
}

export interface CameraScan {
  camera: string;
  exposure: number;
  rows: SensorRow[];
}

export interface TruthMark {
  id: string;
  filter: string;
  x: [number, number];
  y: [number, number];
  minimumOverlap: number;
}

export interface Strip {
  id: string;
  setup: string;
  firstTick: number;
  rows: number;
  scans: CameraScan[];
  truth: TruthMark[];
}

export class InputError extends Error {
  constructor(public readonly field: string, message: string) {
    super(field + '：' + message);
    this.name = 'InputError';
  }
}

export type ObjectValue = Record<string, unknown>;

export function object(value: unknown, field: string): ObjectValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InputError(field, '应是对象');
  }
  return value as ObjectValue;
}

export function strict(value: ObjectValue, field: string, allowed: readonly string[]) {
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra !== undefined) {
    throw new InputError(field + '.' + extra, '未知字段');
  }
}

export function sequence<T>(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  read: (value: unknown, field: string) => T,
): T[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    throw new InputError(field, '材料数量应在 ' + minimum + ' 至 ' + maximum + ' 之间');
  }
  return value.map((item, index) => read(item, field + '[' + index + ']'));
}

export function finite(value: unknown, field: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new InputError(field, '应为有限数且在 ' + minimum + ' 至 ' + maximum + ' 之间');
  }
  return value;
}

export function integer(value: unknown, field: string, minimum: number, maximum: number): number {
  const number = finite(value, field, minimum, maximum);
  if (!Number.isSafeInteger(number)) {
    throw new InputError(field, '应是整数');
  }
  return number;
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(value)) {
    throw new InputError(field, '标识须以字母开始，最多 63 个字符');
  }
  return value;
}

export function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new InputError(field, '应是布尔值');
  }
  return value;
}

export function unique<T>(items: T[], key: (item: T) => string | number, field: string): T[] {
  const seen = new Set<string | number>();
  for (const item of items) {
    const name = key(item);
    if (seen.has(name)) {
      throw new InputError(field, '重复项 ' + name);
    }
    seen.add(name);
  }
  return items;
}

export function bounds(value: unknown, field: string, minimum: number, maximum: number): [number, number] {
  const [start, end] = sequence(value, field, 2, 2, (v, f) => integer(v, f, minimum, maximum));
  if (start >= end) {
    throw new InputError(field, '左闭右开区间必须非空');
  }
  return [start, end];
}

export const maxPixels = 131_072;
export const maxColumns = 512;
export const maxRows = 512;

export function parseJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new InputError('JSON', '正文不完整或格式错误');
  }
}
