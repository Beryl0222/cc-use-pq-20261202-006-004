import type { Filter } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field } from './field.js';

interface Moments {
  mass: Float64Array;
  first: Float64Array;
  noise: Float64Array;
  available: Uint8Array;
  cameras: Uint16Array;
  reason: Uint16Array;
}

function rowMoments(source: Field, tap: number[]): Moments {
  const length = source.width * source.rows;
  const result = {
    mass: new Float64Array(length),
    first: new Float64Array(length),
    noise: new Float64Array(length),
    available: new Uint8Array(length),
    cameras: new Uint16Array(length),
    reason: new Uint16Array(length),
  };
  const radius = (tap.length - 1) / 2;
  for (let row = 0; row < source.rows; row++) {
    const start = row * source.width;
    for (let x = 0; x < source.width; x++) {
      const target = start + x;
      for (let k = 0; k < tap.length; k++) {
        const column = x + k - radius;
        if (column < 0 || column >= source.width || tap[k] === 0) continue;
        const index = start + column;
        result.reason[target] |= source.reason[index];
        if (!source.available[index]) continue;
        const factor = tap[k] * source.coverage[index];
        result.mass[target] += factor;
        result.first[target] += factor * source.values[index];
        result.noise[target] += factor ** 2 * source.variance[index];
        result.available[target] = 1;
        result.cameras[target] |= source.cameras[index];
      }
    }
  }
  return result;
}

export interface Response {
  field: Field;
  standardized: Float64Array;
  filter: Filter;
}

export function response(source: Field, filter: Filter): Response {
  const intermediate = rowMoments(source, filter.horizontal);
  const field = createField(source.width, source.rows);
  const standardized = new Float64Array(field.values.length);
  const radius = (filter.vertical.length - 1) / 2;
  for (let y = 0; y < source.rows; y++) {
    for (let x = 0; x < source.width; x++) {
      let mass = 0;
      let first = 0;
      let noise = 0;
      let cameras = 0;
      let reason = 0;
      const target = y * source.width + x;
      for (const [k, tap] of filter.vertical.entries()) {
        const row = y + k - radius;
        if (row < 0 || row >= source.rows || tap === 0) continue;
        const index = row * source.width + x;
        reason |= intermediate.reason[index];
        if (!intermediate.available[index]) continue;
        mass += tap * intermediate.mass[index];
        first += tap * intermediate.first[index];
        noise += tap * tap * intermediate.noise[index];
        cameras |= intermediate.cameras[index];
      }
      if (mass + 1e-12 < filter.minimumSupport || !mass || !noise || !source.available[target]) {
        field.reason[target] = reason | source.reason[target] | Reason.Filter;
        field.coverage[target] = mass;
        continue;
      }
      const average = first / mass;
      const variance = noise / mass ** 2;
      const sign = filter.direction === 'dark' ? -1 : 1;
      standardized[target] = sign * average / Math.sqrt(variance);
      writeSample(field, target, average, variance, mass, cameras, reason);
    }
  }
  return { field, standardized, filter };
}
