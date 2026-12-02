import { identifier, InputError } from './contract.js';
import type { Field } from './field.js';
import { Reason } from './field.js';
import type { Inspection } from './inspect.js';
import type { Region, Span } from './regions.js';

interface Pending {
  count: number;
  usable: number;
  mask: number;
  numerator: number;
  weight: number;
  saturated: number;
  excluded: number;
  disputed: number;
  contributed: number;
}

function empty(): Pending {
  return {
    count: 0, usable: 0, mask: 0, numerator: 0, weight: 0,
    saturated: 0, excluded: 0, disputed: 0, contributed: 0,
  };
}

function accumulate(stats: Pending, field: Field, i: number, finalMask: number, cameraBit: number) {
  stats.count++;
  const reason = field.reason[i];
  if (reason & Reason.Saturated) stats.saturated++;
  if (reason & (Reason.Disabled | Reason.Hidden)) stats.excluded++;
  if (reason & Reason.Disagreement) stats.disputed++;
  if (!field.available[i]) return;
  stats.usable++;
  const coverage = field.coverage[i];
  stats.weight += coverage;
  stats.numerator += coverage * field.values[i];
  stats.mask |= field.cameras[i];
  if (finalMask & cameraBit) stats.contributed++;
}

function summarize(stats: Pending) {
  return {
    pixels: stats.count,
    available: stats.usable,
    cameraMask: stats.mask,
    meanIntensity: stats.weight ? stats.numerator / stats.weight : null,
    meanCoverage: stats.count ? stats.weight / stats.count : null,
    clippedHigh: stats.saturated,
    excluded: stats.excluded,
    disputed: stats.disputed,
    contributed: stats.contributed,
  };
}

function sensorEvidence(sensor: Field | undefined, consensus: Field, spans: Span[], bit: number) {
  const overall = empty();
  const rows = [];
  for (const span of spans) {
    const detail = empty();
    for (let x = span.start; x < span.end; x++) {
      const i = span.row * consensus.width + x;
      if (sensor) {
        const accepted = consensus.available[i] ? consensus.cameras[i] : 0;
        accumulate(overall, sensor, i, accepted, bit);
        accumulate(detail, sensor, i, accepted, bit);
      } else {
        overall.count++;
        detail.count++;
      }
    }
    rows.push({ row: span.row, start: span.start, end: span.end, ...summarize(detail) });
  }
  return { present: Boolean(sensor), ...summarize(overall), spans: rows };
}

function differenceWithin(spans: Span[], direct: Field, oblique: Field, consensus: Field) {
  let paired = 0;
  let signed = 0;
  let square = 0;
  let disputed = 0;
  let peak: { x: number; y: number; delta: number } | null = null;
  for (const span of spans) {
    for (let x = span.start; x < span.end; x++) {
      const i = span.row * direct.width + x;
      if (!direct.available[i] || !oblique.available[i]) continue;
      const delta = direct.values[i] - oblique.values[i];
      if (consensus.reason[i] & Reason.Disagreement) disputed++;
      paired++;
      signed += delta;
      square += delta * delta;
      if (peak === null || Math.abs(delta) > Math.abs(peak.delta)) {
        peak = { x, y: span.row, delta };
      }
    }
  }
  return {
    paired, disputed, peak,
    average: paired ? signed / paired : null,
    rms: paired ? Math.sqrt(square / paired) : null,
  };
}

export function regionEvidence(result: Inspection, filterValue: unknown, regionValue: unknown) {
  const filter = identifier(filterValue, 'filter');
  if (typeof regionValue !== 'string' || !/^[-A-Za-z0-9_]{3,80}$/.test(regionValue)) {
    throw new InputError('region', '区域标识无效');
  }
  const group = result.report.responses.find(item => item.name === filter);
  const region: Region | undefined = group?.regions.find(item => item.id === regionValue);
  if (!region) throw new InputError('region', '当前记录没有这个响应区域');
  const consensus = result.stages.get('consensus')!.field;
  const direct = result.stages.get('direct')!.field;
  const oblique = result.stages.get('oblique')!.field;
  const overlap = differenceWithin(region.spans, direct, oblique, consensus);
  const cameras = result.report.cameraBits.map(({ id, bit, view }) => ({
    id,
    view,
    bit,
    ...sensorEvidence(result.stages.get('camera:' + id)?.field, consensus, region.spans, bit),
  }));
  const { firstTick, stride } = result.report.grid;
  return {
    region,
    cameras,
    overlap,
    firstTick: firstTick + region.bounds.y[0] * stride,
    endTick: firstTick + region.bounds.y[1] * stride,
  };
}
