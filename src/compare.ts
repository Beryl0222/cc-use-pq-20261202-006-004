import { finite, InputError, object, strict } from './contract.js';
import type { Setup, Strip } from './contract.js';
import type { Inspection, Stage } from './inspect.js';
import { inspect } from './inspect.js';
import { Reason } from './field.js';
import type { Region, Span } from './regions.js';

interface Guardrails {
  intensityTolerance: number;
  responseTolerance: number;
  maximumCoverageLoss: number;
  maximumChangedFraction: number;
  minimumRegionOverlap: number;
}

export function readGuardrails(input: unknown): Guardrails {
  const limits = object(input, 'limits');
  strict(limits, 'limits', [
    'intensityTolerance', 'responseTolerance', 'maximumCoverageLoss',
    'maximumChangedFraction', 'minimumRegionOverlap',
  ]);
  return {
    intensityTolerance: finite(limits.intensityTolerance, 'limits.intensityTolerance', 0, 1000),
    responseTolerance: finite(limits.responseTolerance, 'limits.responseTolerance', 0, 1000),
    maximumCoverageLoss: finite(limits.maximumCoverageLoss, 'limits.maximumCoverageLoss', 0, 1),
    maximumChangedFraction: finite(limits.maximumChangedFraction, 'limits.maximumChangedFraction', 0, 1),
    minimumRegionOverlap: finite(limits.minimumRegionOverlap, 'limits.minimumRegionOverlap', 0.01, 1),
  };
}

interface ColumnDelta {
  x: number;
  comparable: number;
  aboveTolerance: number;
  gained: number;
  lost: number;
  disputedGained: number;
  disputedLost: number;
  provenanceChanged: number;
}

interface StageDelta {
  common: number;
  belowBoth: number;
  gained: number;
  lost: number;
  changed: number;
  changedFraction: number | null;
  lostFraction: number;
  rmse: number | null;
  peak: { x: number; y: number; before: number; after: number } | null;
  columns: ColumnDelta[];
}

function compareStage(before: Stage, after: Stage, tolerance: number): StageDelta {
  const source = before.field;
  const candidate = after.field;
  const columns: ColumnDelta[] = Array.from({ length: source.width }, (_, x) => ({
    x, comparable: 0, aboveTolerance: 0, gained: 0, lost: 0, disputedGained: 0,
    disputedLost: 0, provenanceChanged: 0,
  }));
  let belowBoth = 0;
  let squared = 0;
  let peakError = -1;
  let peak: StageDelta['peak'] = null;
  for (let i = 0; i < source.values.length; i++) {
    const column = columns[i % source.width];
    const y = Math.floor(i / source.width);
    const inBefore = source.available[i] === 1;
    const inAfter = candidate.available[i] === 1;
    const beforeDisputed = (source.reason[i] & Reason.Disagreement) !== 0;
    const afterDisputed = (candidate.reason[i] & Reason.Disagreement) !== 0;
    if (!beforeDisputed && afterDisputed) column.disputedGained++;
    if (beforeDisputed && !afterDisputed) column.disputedLost++;
    if (!inBefore || !inAfter) {
      if (inBefore) column.lost++;
      else if (inAfter) column.gained++;
      else belowBoth++;
      continue;
    }
    const left = before.score?.[i] ?? source.values[i];
    const right = after.score?.[i] ?? candidate.values[i];
    const error = Math.abs(left - right);
    column.comparable++;
    squared += error * error;
    if (error > tolerance) column.aboveTolerance++;
    if (source.cameras[i] !== candidate.cameras[i]) column.provenanceChanged++;
    if (error > peakError) {
      peakError = error;
      peak = { x: column.x, y, before: left, after: right };
    }
  }
  const total = (key: 'comparable' | 'gained' | 'lost' | 'aboveTolerance') =>
    columns.reduce((sum, value) => sum + value[key], 0);
  const common = total('comparable');
  const lost = total('lost');
  const changed = total('aboveTolerance');
  return {
    common,
    belowBoth,
    gained: total('gained'),
    lost,
    changed,
    changedFraction: common > 0 ? changed / common : null,
    lostFraction: common + lost > 0 ? lost / (common + lost) : 0,
    rmse: common > 0 ? Math.sqrt(squared / common) : null,
    peak,
    columns,
  };
}

function spanIntersection(left: Span[], right: Span[]): number {
  let l = 0;
  let r = 0;
  let total = 0;
  while (l < left.length && r < right.length) {
    const a = left[l];
    const b = right[r];
    if (a.row < b.row) {
      l++;
      continue;
    }
    if (b.row < a.row) {
      r++;
      continue;
    }
    total += Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
    if (a.end <= b.end) l++;
    if (b.end <= a.end) r++;
  }
  return total;
}

interface RegionChange {
  before: string;
  after: string;
  overlap: number;
  peakShift: number;
  pixelChange: number;
}

function compareRegions(before: Region[], after: Region[], width: number, rows: number, minimum: number) {
  const index = new Int32Array(width * rows).fill(-1);
  for (const [i, region] of after.entries()) {
    for (const span of region.spans) {
      index.fill(i, span.row * width + span.start, span.row * width + span.end);
    }
  }
  const matches: RegionChange[] = [];
  const paired = new Set<number>();
  const lost = [];
  for (const a of before) {
    const ids = new Set<number>();
    for (const span of a.spans) {
      for (let x = span.start; x < span.end; x++) {
        const i = index[span.row * width + x];
        if (i >= 0 && !paired.has(i)) ids.add(i);
      }
    }
    const ordered = [...ids].sort((i, j) => i - j);
    let chosen = -1;
    let best = 0;
    for (const i of ordered) {
      const b = after[i];
      const pixels = spanIntersection(a.spans, b.spans);
      const fraction = pixels / (a.pixels + b.pixels - pixels);
      if (fraction >= minimum && fraction > best) {
        chosen = i;
        best = fraction;
      }
    }
    if (chosen < 0) {
      lost.push(a.id);
      continue;
    }
    const b = after[chosen];
    paired.add(chosen);
    matches.push({
      before: a.id,
      after: b.id,
      overlap: best,
      peakShift: Math.hypot(a.peak.x - b.peak.x, a.peak.y - b.peak.y),
      pixelChange: b.pixels - a.pixels,
    });
  }
  return { matches, lost, gained: after.filter((_, i) => !paired.has(i)).map(region => region.id) };
}

function validateCompatibility(before: Setup, after: Setup, strip: Strip) {
  if (before.width !== after.width || before.stride !== after.stride || strip.rows > after.maximumRows) {
    throw new InputError('candidate', '标定必须能重放同一个物理网格');
  }
  if (before.filters.length !== after.filters.length) {
    throw new InputError('candidate.filters', '响应类型集合必须一致');
  }
  for (const [i, filter] of before.filters.entries()) {
    const other = after.filters[i];
    if (other.name !== filter.name || other.direction !== filter.direction) {
      throw new InputError('candidate.filters', '响应类型与极性必须一致');
    }
  }
  if (before.cameras.length !== after.cameras.length) {
    throw new InputError('candidate.cameras', '相机集合必须一致');
  }
  for (const [i, a] of before.cameras.entries()) {
    const b = after.cameras[i];
    if (a.id !== b.id || a.view !== b.view || a.columns.length !== b.columns.length) {
      throw new InputError('candidate.cameras', '相机的身份、光路与原始列数必须一致');
    }
  }
}

function compareReports(before: Inspection, after: Inspection, limits: Guardrails) {
  const breaches: { stage: string; code: string }[] = [];
  const stages = [];
  for (const [name, left] of before.stages) {
    const right = after.stages.get(name);
    if (!right) throw new Error('重放丢失计算阶段 ' + name);
    const tolerance = left.score ? limits.responseTolerance : limits.intensityTolerance;
    const detail = compareStage(left, right, tolerance);
    if (detail.lostFraction > limits.maximumCoverageLoss) {
      breaches.push({ stage: name, code: 'availability-loss' });
    }
    if (detail.changedFraction !== null && detail.changedFraction > limits.maximumChangedFraction) {
      breaches.push({ stage: name, code: 'excess-drift' });
    }
    stages.push({ name, tolerance, ...detail });
  }
  const { width, rows } = before.report.grid;
  const responses = before.report.responses.map((result, index) => {
    const next = after.report.responses[index];
    const shapes = compareRegions(result.regions, next.regions, width, rows, limits.minimumRegionOverlap);
    const revised = new Map(next.measurement.marks.map(mark => [mark.mark, mark.status]));
    const truthTransitions = result.measurement.marks.map(mark => ({
      mark: mark.mark, before: mark.status, after: revised.get(mark.mark),
    }));
    if (truthTransitions.some(mark => mark.before === 'matched' && mark.after !== 'matched')) {
      breaches.push({ stage: 'response:' + result.name, code: 'accepted-truth-lost' });
    }
    return { name: result.name, ...shapes, truthTransitions };
  });
  return { withinLimits: breaches.length === 0, breaches, stages, responses };
}

export function compare(before: Setup, after: Setup, strip: Strip, overrides: unknown) {
  const limits = readGuardrails(overrides);
  validateCompatibility(before, after, strip);
  const original = inspect(before, strip);
  const candidate = inspect(after, { ...strip, setup: after.id });
  return {
    source: before.id,
    candidate: after.id,
    strip: strip.id,
    grid: original.report.grid,
    limits,
    ...compareReports(original, candidate, limits),
  };
}
