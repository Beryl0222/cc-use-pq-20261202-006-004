import type { Setup } from './contract.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field } from './field.js';

interface Peer {
  value: number;
  variance: number;
  coverage: number;
}

export interface IndexedPeer extends Peer {
  /** 全局网格下标（row * width + x），用于重放时定位同一个共识格 */
  index: number;
}

export interface Fit {
  level: number;
  noise: number;
  count: number;
  coverage: number;
}

export function fitBackground(peers: Peer[], settings: Setup['background']): Fit | undefined {
  if (peers.length < settings.minimumPeers) return;
  peers.sort((a, b) => a.value - b.value);
  const limit = Math.min(
    Math.floor(peers.length * settings.trimFraction),
    Math.floor((peers.length - settings.minimumPeers) / 2),
  );
  let numerator = 0;
  let weight = 0;
  let noiseNumerator = 0;
  for (let j = limit; j < peers.length - limit; j++) {
    const peer = peers[j];
    numerator += peer.value * peer.coverage;
    noiseNumerator += peer.variance * peer.coverage ** 2;
    weight += peer.coverage;
  }
  if (weight === 0) return;
  const average = numerator / weight;
  let spread = 0;
  for (let j = limit; j < peers.length - limit; j++) {
    const peer = peers[j];
    spread += peer.coverage * (peer.value - average) ** 2;
  }
  const count = peers.length - 2 * limit;
  return {
    level: average,
    noise: Math.max(settings.varianceFloor, spread / weight + noiseNumerator / weight ** 2),
    count,
    coverage: weight / count,
  };
}

/**
 * 单个中心格的背景选择契约：收集同行半径内全部可用邻居，按强度排序后做
 * 两端裁剪。`kept` 是本次实际进入背景估计的邻居（顺序为强度排序），
 * `trimmed` 是被裁掉的两端邻居，`roughness` 是旧契约中的行内波动项
 * spread / weight（背景本地粗糙度，单位为强度平方）。
 */
export interface BackgroundPlan {
  index: number;
  peers: IndexedPeer[];
  kept: IndexedPeer[];
  trimmed: IndexedPeer[];
  limit: number;
  fit: Fit | undefined;
  weight: number;
  spread: number;
  roughness: number;
}

export function planBackground(source: Field, settings: Setup['background']): BackgroundPlan[] {
  const plans: BackgroundPlan[] = [];
  for (let y = 0; y < source.rows; y++) {
    const start = y * source.width;
    for (let x = 0; x < source.width; x++) {
      const index = start + x;
      const peers: IndexedPeer[] = [];
      const low = Math.max(0, x - settings.radius);
      const high = Math.min(source.width - 1, x + settings.radius);
      for (let j = low; j <= high; j++) {
        const peer = start + j;
        if (j === x || !source.available[peer]) continue;
        peers.push({
          index: peer,
          value: source.values[peer],
          variance: source.variance[peer],
          coverage: source.coverage[peer],
        });
      }
      plans.push(makeBackgroundPlan(index, peers, settings));
    }
  }
  return plans;
}

function makeBackgroundPlan(
  index: number, peers: IndexedPeer[], settings: Setup['background'],
): BackgroundPlan {
  if (peers.length < settings.minimumPeers) {
    return { index, peers, kept: [], trimmed: [], limit: 0, fit: undefined, weight: 0, spread: 0, roughness: 0 };
  }
  // 排序稳定且以全局下标兜底，保证重放时裁剪集合唯一确定。
  const ordered = [...peers].sort((a, b) => a.value - b.value || a.index - b.index);
  const limit = Math.min(
    Math.floor(peers.length * settings.trimFraction),
    Math.floor((peers.length - settings.minimumPeers) / 2),
  );
  const kept = ordered.slice(limit, ordered.length - limit);
  const trimmed = [...ordered.slice(0, limit), ...ordered.slice(ordered.length - limit)];
  let numerator = 0;
  let weight = 0;
  let noiseNumerator = 0;
  for (const peer of kept) {
    numerator += peer.value * peer.coverage;
    noiseNumerator += peer.variance * peer.coverage ** 2;
    weight += peer.coverage;
  }
  if (weight === 0) {
    return { index, peers, kept: [], trimmed, limit, fit: undefined, weight: 0, spread: 0, roughness: 0 };
  }
  const average = numerator / weight;
  let spread = 0;
  for (const peer of kept) {
    spread += peer.coverage * (peer.value - average) ** 2;
  }
  const count = kept.length;
  const fit: Fit = {
    level: average,
    noise: Math.max(settings.varianceFloor, spread / weight + noiseNumerator / weight ** 2),
    count,
    coverage: weight / count,
  };
  return { index, peers, kept, trimmed, limit, fit, weight, spread, roughness: spread / weight };
}

export function residual(source: Field, settings: Setup['background']) {
  const plans = planBackground(source, settings);
  const value = createField(source.width, source.rows);
  const base = createField(source.width, source.rows);
  const peerCounts = new Uint8Array(source.values.length);
  for (const plan of plans) {
    const index = plan.index;
    const fit = plan.fit;
    if (fit) {
      peerCounts[index] = fit.count;
      writeSample(base, index, fit.level, fit.noise, fit.coverage, 0);
    } else {
      base.reason[index] = Reason.Background;
    }
    if (!fit || !source.available[index]) {
      value.reason[index] = source.reason[index] | (fit ? 0 : Reason.Background);
      value.coverage[index] = source.coverage[index];
      continue;
    }
    writeSample(value, index, source.values[index] - fit.level,
      source.variance[index] + fit.noise, Math.min(source.coverage[index], fit.coverage),
      source.cameras[index], source.reason[index]);
  }
  return { base, value, peerCounts };
}
