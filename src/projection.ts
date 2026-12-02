import type { CalibratedScan } from './calibration.js';
import type { Setup, Strip } from './contract.js';
import { createField, Reason, writeSample } from './field.js';

export interface Overlap {
  index: number;
  mass: number;
}

export interface AxisPlan {
  buckets: Overlap[][];
  maximumLoad: number;
}

export function projectAxis(starts: readonly number[], physicalWidth: number, origin: number,
  spacing: number, cells: number): AxisPlan {
  const buckets: Overlap[][] = Array.from({ length: cells }, () => []);
  for (const [index, start] of starts.entries()) {
    const end = start + physicalWidth;
    if (end <= origin || start >= origin + cells * spacing) continue;
    const first = Math.max(0, Math.floor((start - origin) / spacing));
    const last = Math.min(cells - 1, Math.ceil((end - origin) / spacing) - 1);
    for (let i = first; i <= last; i++) {
      const low = origin + i * spacing;
      const high = low + spacing;
      const mass = (Math.min(end, high) - Math.max(start, low)) / spacing;
      if (mass > 0) buckets[i].push({ index, mass });
    }
  }
  const maximumLoad = buckets.reduce((max, bucket) => Math.max(max, bucket.length), 0);
  return { buckets, maximumLoad };
}

export function registerScan(scan: CalibratedScan, setup: Setup, strip: Strip, cameraMask: number) {
  const xStarts = scan.camera.columns.map((_, i) => scan.camera.xOffset + i * scan.camera.xPitch);
  const xPlan = projectAxis(xStarts, scan.camera.xPitch, 0, 1, setup.width);
  const yPlan = projectAxis(scan.rows.map(row => row.start), setup.stride, strip.firstTick, setup.stride, strip.rows);
  const field = createField(setup.width, strip.rows);
  for (let y = 0; y < strip.rows; y++) {
    const sourceRows = yPlan.buckets[y];
    for (let x = 0; x < setup.width; x++) {
      const position = y * setup.width + x;
      const sourceColumns = xPlan.buckets[x];
      let mass = 0;
      let total = 0;
      let variance = 0;
      let reason = 0;
      for (const cy of sourceRows) {
        const row = scan.rows[cy.index];
        for (const cx of sourceColumns) {
          const cause = row.reason[cx.index];
          if (cause) {
            reason |= cause;
            continue;
          }
          const scale = cx.mass * cy.mass;
          mass += scale;
          total += scale * row.values[cx.index];
          variance += scale * scale * row.variance[cx.index];
        }
      }
      if (!mass) {
        field.reason[position] = reason | Reason.Gap;
        continue;
      }
      writeSample(field, position, total / mass, variance / (mass * mass),
        Math.min(mass, 1), cameraMask, reason);
    }
  }
  return {
    field,
    id: scan.camera.id,
    view: scan.camera.view,
    trust: scan.camera.trust,
    geometry: { maximumHorizontalLoad: xPlan.maximumLoad, maximumVerticalLoad: yPlan.maximumLoad },
  };
}

export type Registered = ReturnType<typeof registerScan>;
