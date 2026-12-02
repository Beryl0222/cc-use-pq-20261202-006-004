import type { Setup, View, Strip } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field, ViewField } from './field.js';
import type { Registered } from './projection.js';

export interface Fused {
  views: Record<View, ViewField>;
  consensus: Field;
  conflicting: number;
  paired: number;
}

function fuseView(registered: Registered[], setup: Setup, strip: Strip, view: View): ViewField {
  const output = createField(setup.width, strip.rows);
  const paired = new Uint8Array(output.values.length);
  for (let i = 0; i < output.values.length; i++) {
    let coverage = 0;
    let weight = 0;
    let weighted = 0;
    let variance = 0;
    let reasons = 0;
    let cameraMask = 0;
    let contributing = 0;
    for (const sensor of registered) {
      const data = sensor.field;
      reasons |= data.reason[i];
      if (!data.available[i]) continue;
      const rawWeight = sensor.trust * data.coverage[i] / data.variance[i];
      const w = Math.min(setup.fusion.maximumWeight, rawWeight);
      weight += w;
      weighted += w * data.values[i];
      variance += w * w * data.variance[i];
      coverage = Math.max(coverage, data.coverage[i]);
      cameraMask |= data.cameras[i];
      contributing++;
    }
    if (coverage + 1e-12 < setup.fusion.minimumCoverage || weight === 0) {
      output.reason[i] = reasons | (weight > 0 ? Reason.Coverage : Reason.Gap);
      output.coverage[i] = coverage;
      continue;
    }
    writeSample(output, i, weighted / weight, variance / (weight * weight), coverage, cameraMask, reasons);
    paired[i] = Number(contributing >= 2);
  }
  return { ...output, view, paired };
}

function take(output: Field, source: Field, i: number, reason: number) {
  writeSample(output, i, source.values[i], source.variance[i], source.coverage[i], source.cameras[i], reason);
}

export function fuse(registered: Registered[], setup: Setup, strip: Strip): Fused {
  const direct = fuseView(registered.filter(sensor => sensor.view === 'direct'), setup, strip, 'direct');
  const oblique = fuseView(registered.filter(sensor => sensor.view === 'oblique'), setup, strip, 'oblique');
  const consensus = createField(setup.width, strip.rows);
  let conflicting = 0;
  let paired = 0;
  for (let i = 0; i < consensus.values.length; i++) {
    const first = direct.available[i] === 1;
    const second = oblique.available[i] === 1;
    const reason = direct.reason[i] | oblique.reason[i];
    if (first && second) {
      const delta = direct.values[i] - oblique.values[i];
      if (Math.abs(delta) > setup.fusion.disagreement) {
        consensus.reason[i] = reason | Reason.Disagreement;
        consensus.coverage[i] = Math.max(direct.coverage[i], oblique.coverage[i]);
        consensus.cameras[i] = direct.cameras[i] | oblique.cameras[i];
        conflicting++;
        continue;
      }
      paired++;
      writeSample(consensus, i, 0.5 * (direct.values[i] + oblique.values[i]),
        0.25 * (direct.variance[i] + oblique.variance[i]),
        Math.min(direct.coverage[i], oblique.coverage[i]), direct.cameras[i] | oblique.cameras[i], reason);
    } else if (first || second) {
      take(consensus, first ? direct : oblique, i, reason);
    } else {
      consensus.reason[i] = reason;
      consensus.coverage[i] = Math.max(direct.coverage[i], oblique.coverage[i]);
    }
  }
  return { views: { direct, oblique }, consensus, conflicting, paired };
}
