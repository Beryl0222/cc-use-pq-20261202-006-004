import type { Camera, Setup, Strip } from '../src/contract.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';

export function camera(id: string, view: Camera['view'], width: number): Camera {
  return {
    id, view, xOffset: 0, xPitch: 1, yOffset: 0,
    floor: 10, ceiling: 5100, trust: 1,
    columns: Array.from({ length: width }, () => ({ dark: 100, flat: 2100, variance: 1, enabled: true })),
  };
}

export function configuration(): Setup {
  return {
    id: 'Film',
    width: 16,
    stride: 10,
    maximumRows: 20,
    cameras: [camera('Direct', 'direct', 16), camera('Oblique', 'oblique', 16)],
    background: { radius: 5, minimumPeers: 4, varianceFloor: 1e-6, trimFraction: 0.24 },
    fusion: { disagreement: 0.08, maximumWeight: 1e6, minimumCoverage: 0.5 },
    filters: [
      { name: 'Bright', direction: 'bright', horizontal: [1], vertical: [1], minimumSupport: 0.5, weak: 3, strong: 5, minimumPixels: 2 },
      { name: 'Dark', direction: 'dark', horizontal: [1], vertical: [1], minimumSupport: 0.5, weak: 3, strong: 5, minimumPixels: 2 },
    ],
  };
}

export function material(): Strip {
  const width = 16;
  const rows = 10;
  return {
    id: 'Strip', setup: 'Film', rows, firstTick: 100,
    scans: ['Direct', 'Oblique'].map(name => ({
      camera: name, exposure: 1,
      rows: Array.from({ length: rows }, (_, y) => ({
        tick: 100 + y * 10,
        counts: Array.from({ length: width }, (_, x) => {
          if (x === 7 && y >= 2 && y < 5) return 1500;
          if (x === 11 && y >= 6 && y < 8) return 700;
          if (x === 2 && y >= 5 && y < 8 && name === 'Direct') return 1400;
          return 1100;
        }),
        hidden: y >= 3 && y < 7 && name === 'Oblique' ? [13] : [],
      })),
    })),
    truth: [
      { id: 'BrightScratch', filter: 'Bright', x: [7, 8], y: [2, 5], minimumOverlap: 0.8 },
      { id: 'DarkScratch', filter: 'Dark', x: [11, 12], y: [6, 8], minimumOverlap: 0.8 },
      { id: 'Unseen', filter: 'Bright', x: [2, 3], y: [5, 8], minimumOverlap: 0.2 },
    ],
  };
}

export function sample() {
  const setup = readSetup(configuration());
  return { setup, strip: readStrip(material(), setup) };
}

export const limits = {
  intensityTolerance: 0.005,
  responseTolerance: 0.1,
  maximumCoverageLoss: 0,
  maximumChangedFraction: 0,
  minimumRegionOverlap: 0.4,
};

export const diagnosticOptions = {
  window: { left: 0, top: 0, width: 16, height: 10 },
  minimumPairs: 2,
  minimumRun: 2,
  biasLimit: 0.04,
  dispersionFloor: 1e-6,
};
