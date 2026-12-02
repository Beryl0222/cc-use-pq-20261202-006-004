import type { Camera, CameraScan } from './contract.js';
import { Reason } from './field.js';

export interface CorrectedRow {
  start: number;
  values: Float64Array;
  variance: Float64Array;
  reason: Uint16Array;
}

export interface CalibrationStats {
  input: number;
  usable: number;
  disabled: number;
  hidden: number;
  clippedLow: number;
  clippedHigh: number;
}

export interface CalibratedScan {
  camera: Camera;
  rows: CorrectedRow[];
  stats: CalibrationStats;
}

export function calibrate(camera: Camera, scan: CameraScan): CalibratedScan {
  if (camera.id !== scan.camera) {
    throw new RangeError('相机标识与标定不一致');
  }
  const width = camera.columns.length;
  const stats: CalibrationStats = {
    input: width * scan.rows.length,
    usable: 0,
    disabled: 0,
    hidden: 0,
    clippedLow: 0,
    clippedHigh: 0,
  };
  const scale = camera.columns.map(column => (column.flat - column.dark) * scan.exposure);
  const rows = scan.rows.map(row => {
    const corrected: CorrectedRow = {
      start: row.tick + camera.yOffset,
      values: new Float64Array(width),
      variance: new Float64Array(width),
      reason: new Uint16Array(width),
    };
    const hidden = new Set(row.hidden);
    for (let i = 0; i < width; i++) {
      const raw = row.counts[i];
      const column = camera.columns[i];
      if (!column.enabled) {
        stats.disabled++;
        corrected.reason[i] |= Reason.Disabled;
      }
      if (hidden.has(i)) {
        stats.hidden++;
        corrected.reason[i] |= Reason.Hidden;
      }
      if (raw <= camera.floor) {
        stats.clippedLow++;
        corrected.reason[i] |= Reason.TooDark;
      }
      if (raw >= camera.ceiling) {
        stats.clippedHigh++;
        corrected.reason[i] |= Reason.Saturated;
      }
      if (corrected.reason[i]) continue;
      const difference = raw - column.dark;
      const denominator = scale[i];
      corrected.values[i] = difference / denominator;
      corrected.variance[i] = (column.variance + Math.max(difference, 0)) / (denominator * denominator);
      stats.usable++;
    }
    return corrected;
  });
  return { camera, rows, stats };
}
