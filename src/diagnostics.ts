import { finite, integer, object, strict, InputError } from './contract.js';
import { Reason } from './field.js';
import type { Field } from './field.js';
import { readWindow } from './inspect.js';
import type { Inspection, Window } from './inspect.js';

type CellKind = 'agreement' | 'disagreement' | 'direct-only' | 'oblique-only' | 'unobserved';

interface DiagnosticSettings {
  window: Window;
  biasLimit: number;
  minimumPairs: number;
  minimumRun: number;
  dispersionFloor: number;
}

function settings(input: unknown, shape: Field): DiagnosticSettings {
  const data = object(input, 'diagnostics');
  strict(data, 'diagnostics', ['window', 'biasLimit', 'minimumPairs', 'minimumRun', 'dispersionFloor']);
  const window = readWindow(data.window, shape);
  return {
    window,
    biasLimit: finite(data.biasLimit, 'diagnostics.biasLimit', 0, 100),
    minimumPairs: integer(data.minimumPairs, 'diagnostics.minimumPairs', 1, Math.max(window.height, window.width)),
    minimumRun: integer(data.minimumRun, 'diagnostics.minimumRun', 1, window.height),
    dispersionFloor: finite(data.dispersionFloor, 'diagnostics.dispersionFloor', 1e-12, 100),
  };
}

interface Optics {
  direct: Field;
  oblique: Field;
  consensus: Field;
}

interface Observation {
  kind: CellKind;
  delta: number | null;
  variance: number | null;
  cameraMask: number;
}

function observe({ direct, oblique, consensus }: Optics, index: number): Observation {
  const a = Boolean(direct.available[index]);
  const b = Boolean(oblique.available[index]);
  const cameraMask = direct.cameras[index] | oblique.cameras[index];
  if (a && b) {
    return {
      kind: consensus.reason[index] & Reason.Disagreement ? 'disagreement' : 'agreement',
      delta: direct.values[index] - oblique.values[index],
      variance: direct.variance[index] + oblique.variance[index],
      cameraMask,
    };
  }
  return {
    kind: a ? 'direct-only' : b ? 'oblique-only' : 'unobserved',
    delta: null,
    variance: null,
    cameraMask,
  };
}

function median(values: number[]): number {
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

interface BandStats {
  count: number;
  agreement: number;
  disagreement: number;
  directOnly: number;
  obliqueOnly: number;
  unobserved: number;
  medianDifference: number | null;
  medianAbsoluteDeviation: number | null;
  normalizedDifference: number | null;
  status: 'insufficient' | 'direct-higher' | 'oblique-higher' | 'within-limit';
}

function band(samples: Observation[], options: DiagnosticSettings): BandStats {
  let agreement = 0;
  let disagreement = 0;
  let directOnly = 0;
  let obliqueOnly = 0;
  let unobserved = 0;
  const differences = [];
  const variances = [];
  for (const sample of samples) {
    switch (sample.kind) {
      case 'agreement': agreement++; break;
      case 'disagreement': disagreement++; break;
      case 'direct-only': directOnly++; break;
      case 'oblique-only': obliqueOnly++; break;
      case 'unobserved': unobserved++; break;
    }
    if (sample.delta !== null && sample.variance !== null) {
      differences.push(sample.delta);
      variances.push(sample.variance);
    }
  }
  const count = differences.length;
  const counts = { count, agreement, disagreement, directOnly, obliqueOnly, unobserved };
  if (count < options.minimumPairs) {
    return {
      ...counts, medianDifference: null, medianAbsoluteDeviation: null,
      normalizedDifference: null, status: 'insufficient',
    };
  }
  const middle = median(differences.sort((a, b) => a - b));
  const mad = median(differences.map(value => Math.abs(value - middle)).sort((a, b) => a - b));
  const measurement = median(variances.sort((a, b) => a - b));
  const dispersion = Math.max(1.4826 * mad, Math.sqrt(measurement), options.dispersionFloor);
  return {
    ...counts,
    medianDifference: middle,
    medianAbsoluteDeviation: mad,
    normalizedDifference: middle / dispersion,
    status: middle > options.biasLimit ? 'direct-higher' :
      middle < -options.biasLimit ? 'oblique-higher' : 'within-limit',
  };
}

interface Excursion {
  column: number;
  firstRow: number;
  endRow: number;
  kind: Exclude<CellKind, 'agreement'>;
  cameraMask: number;
  peakDifference: number | null;
}

function excursions(samples: Observation[], x: number, firstRow: number, minimum: number) {
  const findings: Excursion[] = [];
  let current: Excursion | undefined;
  function finish() {
    if (current && current.endRow - current.firstRow >= minimum) findings.push(current);
  }
  for (const [i, cell] of samples.entries()) {
    const y = i + firstRow;
    if (cell.kind === 'agreement') {
      finish();
      current = undefined;
      continue;
    }
    if (!current || current.kind !== cell.kind || current.cameraMask !== cell.cameraMask) {
      finish();
      current = {
        column: x,
        firstRow: y,
        endRow: y + 1,
        kind: cell.kind,
        cameraMask: cell.cameraMask,
        peakDifference: cell.delta,
      };
      continue;
    }
    current.endRow = y + 1;
    if (cell.delta !== null &&
        (current.peakDifference === null || Math.abs(cell.delta) > Math.abs(current.peakDifference))) {
      current.peakDifference = cell.delta;
    }
  }
  finish();
  return findings;
}

export function opticalDiagnostics(result: Inspection, config: unknown) {
  const direct = result.stages.get('direct')?.field;
  const oblique = result.stages.get('oblique')?.field;
  const consensus = result.stages.get('consensus')?.field;
  if (!direct || !oblique || !consensus) throw new InputError('run', '缺少双照明计算阶段');
  const options = settings(config, consensus);
  const { window } = options;
  const samplesByRow: Observation[][] = [];
  const samplesByColumn: Observation[][] = Array.from({ length: window.width }, () => []);
  for (let dy = 0; dy < window.height; dy++) {
    const row: Observation[] = [];
    for (let dx = 0; dx < window.width; dx++) {
      const index = (dy + window.top) * consensus.width + dx + window.left;
      const cell = observe({ direct, oblique, consensus }, index);
      row.push(cell);
      samplesByColumn[dx].push(cell);
    }
    samplesByRow.push(row);
  }
  const { firstTick, stride } = result.report.grid;
  const rows = samplesByRow.map((samples, index) => {
    const y = window.top + index;
    return { y, tick: firstTick + y * stride, ...band(samples, options) };
  });
  const columns = samplesByColumn.map((samples, index) => ({
    x: window.left + index, ...band(samples, options),
  }));
  const intervals = samplesByColumn.flatMap((samples, index) =>
    excursions(samples, window.left + index, window.top, options.minimumRun),
  );
  return {
    options,
    rows,
    columns,
    intervals: intervals.map(item => ({
      ...item,
      firstTick: firstTick + item.firstRow * stride,
      endTick: firstTick + item.endRow * stride,
    })),
  };
}
