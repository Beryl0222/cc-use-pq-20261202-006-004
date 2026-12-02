import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Direction, Filter, Setup, Strip } from '../src/contract.js';
import { Reason } from '../src/field.js';
import {
  buildSharedTrace,
  classifySharedScore,
  enumerateCell,
  sharedStripReport,
  sharedWindowReport,
  SharedModeError,
} from '../src/shared.js';
import { readSetup } from '../src/setup.js';
import { InspectionStore } from '../src/store.js';
import { createInspectionServer } from '../src/http.js';
import { configuration, material, sample } from './fixtures.js';

function close(actual: number, expected: number, tolerance = 1e-10) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    actual + ' ≠ ' + expected + '（容差 ' + tolerance + '）');
}

interface CaseSpec {
  width: number;
  rawColumns: number;
  xOffset: number;
  xPitch: number;
  yOffset: number;
  stride: number;
  firstTick: number;
  rowTicks: number[];
  counts: number[][];
  hidden?: number[][];
  columnVariance?: number;
  backgroundRadius?: number;
  backgroundPeers?: number;
  trimFraction?: number;
  varianceFloor?: number;
  horizontal?: number[];
  vertical?: number[];
  filterName?: string;
  direction?: Direction;
  minimumSupport?: number;
}

/** 构造单相机小尺寸合成片：几何、核、背景契约全部显式给定。 */
function buildCase(spec: CaseSpec): { setup: Setup; strip: Strip } {
  const filter: Filter = {
    name: spec.filterName ?? 'Probe',
    direction: spec.direction ?? 'bright',
    horizontal: spec.horizontal ?? [1],
    vertical: spec.vertical ?? [1],
    minimumSupport: spec.minimumSupport ?? 0.01,
    weak: 2,
    strong: 4,
    minimumPixels: 1,
  };
  const setup: Setup = {
    id: 'Case',
    width: spec.width,
    stride: spec.stride,
    maximumRows: 16,
    cameras: [{
      id: 'Direct',
      view: 'direct',
      xOffset: spec.xOffset,
      xPitch: spec.xPitch,
      yOffset: spec.yOffset,
      floor: 10,
      ceiling: 5100,
      trust: 1,
      columns: Array.from({ length: spec.rawColumns }, () => ({
        dark: 100, flat: 2100, variance: spec.columnVariance ?? 400, enabled: true,
      })),
    }],
    background: {
      radius: spec.backgroundRadius ?? 1,
      minimumPeers: spec.backgroundPeers ?? 1,
      varianceFloor: spec.varianceFloor ?? 1e-9,
      trimFraction: spec.trimFraction ?? 0,
    },
    fusion: { disagreement: 0.08, maximumWeight: 1e6, minimumCoverage: 0.5 },
    filters: [filter],
  };
  const strip: Strip = {
    id: 'CaseStrip',
    setup: 'Case',
    firstTick: spec.firstTick,
    rows: spec.rowTicks.length,
    scans: [{
      camera: 'Direct',
      exposure: 1,
      rows: spec.rowTicks.map((tick, r) => ({
        tick,
        counts: spec.counts[r],
        hidden: spec.hidden?.[r] ?? [],
      })),
    }],
    truth: [],
  };
  return { setup, strip };
}

const V = 1e-4; // 每根原始读数在 counts=dark=100、column.variance=400 下的标定读噪方差
const darkCounts = (rows: number, columns: number) =>
  Array.from({ length: rows }, () => Array.from({ length: columns }, () => 100));

function sourceOf(cell: ReturnType<typeof enumerateCell>, tick: number, row: number, column: number) {
  const found = cell.sources.find(s => s.tick === tick && s.row === row && s.column === column);
  assert.ok(found, `缺少来源 tick=${tick} row=${row} c=${column}`);
  return found!;
}

test('差分抵消（覆盖加权背景）：同源读数经中心与留用背景邻居的异号路径合并后大幅缩小', () => {
  // 横向半格错配（xOffset=0.5, xPitch=1）：原始列 0 以两半分别进入格 0、格 1。
  // 目标格 (1,0)，背景半径 1、邻居 {0,2} 不裁剪。格 0 只有半份交叠、共识覆盖
  // 0.5，故背景权重按覆盖归一为 b0=1/3、b2=2/3（本次冻结的质量权重）：
  //   C0=X0, C1=0.5X0+0.5X1, C2=0.5X1+0.5X2
  //   Z1 = C1 - (C0/3 + 2C2/3) = (1/6)X0 + (1/6)X1 - (1/3)X2
  // X0 的两条路径 +0.5 与 -1/3 异号合并为 +1/6（差分抵消）。
  const { setup, strip } = buildCase({
    width: 6, rawColumns: 6, xOffset: 0.5, xPitch: 1, yOffset: 0,
    stride: 10, firstTick: 100, rowTicks: [100],
    counts: darkCounts(1, 6),
    backgroundRadius: 1, backgroundPeers: 2, trimFraction: 0,
    horizontal: [1], vertical: [1], filterName: 'Cancel',
  });
  const trace = buildSharedTrace(setup, strip);
  const target = 0 * setup.width + 1; // 全局下标：(x=1,y=0)
  const cell = enumerateCell(trace, 'Cancel', 1, 0, { detail: true });

  assert.equal(cell.status, 'ready');
  assert.equal(cell.uniqueSources, 3);
  assert.equal(cell.leafTerms, 5);
  assert.equal(cell.value, 0);

  const x0 = sourceOf(cell, 100, 0, 0);
  close(x0.coefficient, 1 / 6, 1e-12);
  assert.equal(x0.paths.length, 2);
  close(x0.paths[0].coefficient, 0.5, 1e-12);    // 中心 C1 的投影系数
  close(x0.paths[1].coefficient, -1 / 3, 1e-12); // 背景 C0：-b0·(C0 归一系数 1)
  assert.ok(x0.cancelling);
  assert.ok(x0.contribution < x0.independentContribution);
  close(x0.independentContribution, (13 / 36) * V, 1e-14);

  const x1 = sourceOf(cell, 100, 0, 1);
  close(x1.coefficient, 1 / 6, 1e-12);
  assert.ok(x1.cancelling); // +0.5 中心路径与 -1/3 背景路径部分抵消
  const x2 = sourceOf(cell, 100, 0, 2);
  close(x2.coefficient, -1 / 3, 1e-12);
  assert.equal(x2.paths.length, 1);

  // 合并后读噪方差：(1/36+1/36+1/9)v = v/6。
  close(cell.readNoiseVariance, V / 6, 1e-14);
  close(cell.roughnessVariance, 0, 1e-14); // 均匀片，邻居无行内波动
  close(cell.floorVariance, 1e-9, 1e-18);  // 单格 alpha=1 的契约下限
  close(cell.totalVariance, V / 6 + 1e-9, 1e-14);
  // 同源协方差净额为负：合并 v/6 对独立路径平方和 5v/6，调整 -2v/3。
  close(cell.covarianceAdjustment, -2 * V / 3, 1e-14);
  assert.equal(cell.cancellationSources, 2);
  const recomputed = cell.sources.reduce((sum, s) => sum + s.coefficient ** 2 * s.variance, 0);
  close(recomputed, cell.readNoiseVariance, 1e-18);

  // 历史独立模式在同一格仍按阶段独立传播，得到 5v/6（把同源重复当独立）。
  const legacy = trace.responses.get('Cancel')!;
  close(legacy.field.variance[target], (5 / 6) * V, 1e-14);
  assert.equal(cell.legacyScore, 0);

  // 冻结结构可重放：留用邻居恰为全局格 0、2，覆盖权重 1/3、2/3，无裁剪；核支持只有目标本身。
  assert.deepEqual(cell.frozen!.background[0].keptPeers, [0, 2]);
  assert.deepEqual(cell.frozen!.background[0].trimmedPeers, []);
  close(cell.frozen!.background[0].peerWeights[0].weight, 1 / 3, 1e-12);
  close(cell.frozen!.background[0].peerWeights[1].weight, 2 / 3, 1e-12);
  assert.equal(cell.frozen!.kernelSupport.length, 1);
  close(cell.frozen!.kernelSupport[0].alpha, 1, 1e-12);
  assert.ok(cell.frozen!.fusionWeights.some(w => w.camera === 'Direct' && w.weight > 0));

  // 长条带输出与小窗复算在同一格严格对上。
  const stripReport = sharedStripReport(setup, strip, 'Cancel');
  const windowReport = sharedWindowReport(setup, strip, 'Cancel', { left: 0, top: 0, width: 6, height: 1 });
  const fromStrip = {
    score: stripReport.scores[target],
    read: stripReport.readNoiseVariance[target],
    status: stripReport.statuses[target],
    sources: stripReport.uniqueSources[target],
  };
  const fromWindow = windowReport.rows[0][1];
  assert.equal(fromWindow.score, fromStrip.score);
  close(fromWindow.readNoiseVariance, fromStrip.read!, 1e-18);
  assert.equal(fromWindow.status, fromStrip.status);
  assert.equal(fromWindow.uniqueSources, fromStrip.sources);
});

test('差分抵消（精确归零）：一条原始列同时覆盖中心格与唯一留用背景邻居时来源系数完全抵消', () => {
  // 宽度 2 的网格、仅 1 条原始列，足迹 [0.5,1.5] 以等半质量进入格 0 与格 1；
  // 目标 (0,0) 的背景只有邻居 (1,0)（minimumPeers=1），两格归一化后都是同一 X0。
  // Z0 = C0 - B0 = X0 - X0 = 0：同一来源两条路径 +1 与 -1 合并为 λ=0，读噪
  // 方差为零；契约下限仍提供独立背景不确定，状态是 background-only 而非 no-evidence。
  const { setup, strip } = buildCase({
    width: 2, rawColumns: 1, xOffset: 0.5, xPitch: 1, yOffset: 0,
    stride: 10, firstTick: 100, rowTicks: [100],
    counts: darkCounts(1, 1),
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [1], filterName: 'ExactCancel',
  });
  const trace = buildSharedTrace(setup, strip);
  const cell = enumerateCell(trace, 'ExactCancel', 0, 0, { detail: true });

  assert.equal(cell.status, 'background-only');
  assert.equal(cell.score, 0);
  assert.equal(cell.uniqueSources, 1);
  assert.equal(cell.leafTerms, 2);
  assert.equal(cell.readNoiseVariance, 0);
  assert.ok(cell.totalVariance > 0);
  close(cell.floorVariance, 1e-9, 1e-18);
  close(cell.covarianceAdjustment, -2 * V, 1e-14); // 路径平方和 2v 被协方差全部抵消
  const only = cell.sources[0];
  close(only.coefficient, 0, 1e-15);
  assert.equal(only.paths.length, 2);
  assert.ok(only.cancelling);
  assert.equal(only.contribution, 0);
  close(only.independentContribution, 2 * V, 1e-14);
  assert.deepEqual(cell.frozen!.background[0].keptPeers, [1]);
  assert.equal(cell.frozen!.background[0].peerWeights[0].weight, 1);

  // 历史模式仍把同一来源的两次出现当独立读数，给出 2v 的方差。
  const legacy = trace.responses.get('ExactCancel')!;
  close(legacy.field.variance[0], 2 * V, 1e-14);
});

test('卷积叠加：同一原始行读数经两个同号核抽头进入，合并系数放大其方差贡献', () => {
  // 纵向半格错配（yOffset=5，步长 10，tick 100/110/120），横向完全对齐。
  // 垂直核 [0.25,0.5,0.25] 作用于目标 (1,1)；覆盖权重使 alpha=(1/7,4/7,2/7)。
  // 原始行 r=1(tick110) 的第 1 列分别以系数 2/7（中抽头中心）与 1/7（下抽头中心）
  // 进入 A，同号合并为 3/7；若按独立路径平方和只有 5/49。
  const { setup, strip } = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 5,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Conv',
  });
  const trace = buildSharedTrace(setup, strip);
  const cell = enumerateCell(trace, 'Conv', 1, 1, { detail: true });
  const target = 1 * setup.width + 1;

  assert.equal(cell.status, 'ready');
  close(cell.supportMass, 7 / 8, 1e-12);
  const shared = sourceOf(cell, 110, 1, 1);
  close(shared.coefficient, 3 / 7, 1e-12);
  assert.equal(shared.paths.length, 2);
  close(shared.paths[0].coefficient, 2 / 7, 1e-12);
  close(shared.paths[1].coefficient, 1 / 7, 1e-12);
  assert.ok(shared.amplifying);
  assert.ok(!shared.cancelling);
  close(shared.contribution, (9 / 49) * V, 1e-14);
  close(shared.independentContribution, (5 / 49) * V, 1e-14);
  assert.ok(shared.contribution > shared.independentContribution);

  // 逐源枚举的完整系数表：
  //   c=1: r0=3/7, r1=3/7, r2=1/7；c=0/c=2: r0=-3/14, r1=-3/14, r2=-1/14。
  close(cell.readNoiseVariance, (57 / 98) * V, 1e-14);
  close(cell.covarianceAdjustment, (24 / 98) * V, 1e-14);
  close(cell.roughnessVariance, 0, 1e-14);
  close(cell.floorVariance, (3 / 7) * 1e-9, 1e-18); // Σ alpha² = 21/49 = 3/7
  assert.equal(cell.amplificationSources, 6);
  assert.equal(cell.cancellationSources, 0);

  // 历史独立分数的方差只到 33/98 v，共源核算后同号叠加使读数方差变大。
  const legacy = trace.responses.get('Conv')!;
  close(legacy.field.variance[target], (33 / 98) * V, 1e-14);
  assert.ok(cell.readNoiseVariance > legacy.field.variance[target]);

  // 冻结核支持记录了覆盖截断后的三个抽头与归一化 alpha。
  const alphas = cell.frozen!.kernelSupport.map(tap => tap.alpha);
  assert.deepEqual(alphas.map(a => Number(a.toFixed(12))), [1 / 7, 4 / 7, 2 / 7].map(a => Number(a.toFixed(12))));
});

test('遮挡改变有效核支持：被隐藏来源消失、质量与系数重建，且长条带与窗口仍对上', () => {
  const base = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 5,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Conv',
  });
  const before = enumerateCell(buildSharedTrace(base.setup, base.strip), 'Conv', 1, 1, { detail: true });
  assert.ok(before.sources.some(s => s.tick === 110 && s.row === 1 && s.column === 1));
  close(before.supportMass, 7 / 8, 1e-12);

  const occluded = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 5,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    hidden: [[], [1], []], // 原始行 r=1 的第 1 列被遮挡
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Conv',
  });
  const trace = buildSharedTrace(occluded.setup, occluded.strip);
  const after = enumerateCell(trace, 'Conv', 1, 1, { detail: true });

  assert.equal(after.status, 'ready');
  assert.ok(!after.sources.some(s => s.tick === 110 && s.row === 1 && s.column === 1));
  close(after.supportMass, 0.5, 1e-12); // 上下两个中心格覆盖降为 0.5，质量重归一
  assert.ok(after.reason & Reason.Hidden);
  const middleTap = after.frozen!.kernelSupport.find(tap => tap.y === 1 && tap.x === 1)!;
  close(middleTap.weight, 0.25, 1e-12); // 0.5 垂直抽头 × 残差覆盖 0.5
  close(middleTap.alpha, 0.5, 1e-12);

  // 遮挡后的长条带输出与整窗重放逐格一致。
  const stripReport = sharedStripReport(occluded.setup, occluded.strip, 'Conv');
  const windowReport = sharedWindowReport(occluded.setup, occluded.strip, 'Conv',
    { left: 0, top: 0, width: 3, height: 3 });
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      const i = y * 3 + x;
      const w = windowReport.rows[y][x];
      assert.equal(w.score, stripReport.scores[i]);
      assert.equal(w.status, stripReport.statuses[i]);
      close(w.readNoiseVariance, stripReport.readNoiseVariance[i], 1e-18);
      close(w.totalVariance, stripReport.totalVariance[i], 1e-18);
      assert.equal(w.uniqueSources, stripReport.uniqueSources[i]);
    }
  }

  // 同一列在所有原始行被遮挡时，目标彻底没有可用证据：no-evidence 与零方差区分。
  const fullyHidden = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 5,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    hidden: [[1], [1], [1]],
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Conv',
  });
  const dead = enumerateCell(buildSharedTrace(fullyHidden.setup, fullyHidden.strip), 'Conv', 1, 1);
  assert.equal(dead.status, 'no-evidence');
  assert.equal(dead.score, null);
  assert.equal(dead.supportMass, 0);
  assert.ok(dead.reason & Reason.Filter);
  assert.ok(dead.reason & Reason.Hidden);
});

test('无共源对照：完全对齐的独立曝光下每来源只有一条路径，协方差调整为零且与旧方差一致', () => {
  const aligned = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 0,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Control',
  });
  const trace = buildSharedTrace(aligned.setup, aligned.strip);
  const cell = enumerateCell(trace, 'Control', 1, 1, { detail: true });
  const target = 4;

  assert.equal(cell.status, 'ready');
  assert.equal(cell.uniqueSources, 9);
  assert.ok(cell.sources.every(s => s.paths.length === 1));
  assert.equal(cell.cancellationSources, 0);
  assert.equal(cell.amplificationSources, 0);
  close(cell.covarianceAdjustment, 0, 1e-18);
  close(cell.readNoiseVariance, (9 / 16) * V, 1e-14); // alpha=[.25,.5,.25] 的逐源平方和
  const legacy = trace.responses.get('Control')!;
  close(legacy.field.variance[target], (9 / 16) * V, 1e-14);
  close(cell.readNoiseVariance, legacy.field.variance[target], 1e-14);

  // 与半格错配的同强度（全零近均匀）片相比，噪声来源与方差明显不同。
  const half = buildCase({
    width: 3, rawColumns: 3, xOffset: 0, xPitch: 1, yOffset: 5,
    stride: 10, firstTick: 100, rowTicks: [100, 110, 120],
    counts: darkCounts(3, 3),
    backgroundRadius: 1, backgroundPeers: 1, trimFraction: 0,
    horizontal: [1], vertical: [0.25, 0.5, 0.25], filterName: 'Control',
  });
  const halfCell = enumerateCell(buildSharedTrace(half.setup, half.strip), 'Control', 1, 1);
  assert.ok(Math.abs(halfCell.readNoiseVariance - cell.readNoiseVariance) > 1e-6);
  assert.ok(halfCell.amplificationSources > 0);
  assert.ok(halfCell.covarianceAdjustment !== 0);
});

test('零读噪时契约仍区分背景不确定、完全确定性与无证据三种状态', () => {
  const withRoughness = classifySharedScore({
    gated: true, readNoiseVariance: 0, roughnessVariance: 2.5e-7, floorVariance: 0,
    value: 0.5, direction: 'bright',
  });
  assert.equal(withRoughness.status, 'background-only');
  close(withRoughness.score!, 0.5 / Math.sqrt(2.5e-7), 1e-10);

  const deterministic = classifySharedScore({
    gated: true, readNoiseVariance: 0, roughnessVariance: 0, floorVariance: 0,
    value: 0.5, direction: 'dark',
  });
  assert.equal(deterministic.status, 'deterministic');
  assert.equal(deterministic.score, null);

  const noEvidence = classifySharedScore({
    gated: false, readNoiseVariance: 0, roughnessVariance: 0, floorVariance: 0,
    value: null, direction: 'bright',
  });
  assert.equal(noEvidence.status, 'no-evidence');
  assert.equal(noEvidence.score, null);
});

test('局部证据展开超限时显式失败，绝不静默回落旧分数', () => {
  const { setup, strip } = buildCase({
    width: 6, rawColumns: 6, xOffset: 0.5, xPitch: 1, yOffset: 0,
    stride: 10, firstTick: 100, rowTicks: [100], counts: darkCounts(1, 6),
    backgroundRadius: 1, backgroundPeers: 2, trimFraction: 0, filterName: 'Cancel',
  });
  const trace = buildSharedTrace(setup, strip);
  assert.throws(
    () => enumerateCell(trace, 'Cancel', 1, 0, { maxLeafTerms: 2 }),
    (error: unknown) => error instanceof SharedModeError && error.code === 'complex-evidence',
  );
  assert.throws(
    () => enumerateCell(trace, 'Missing', 0, 0),
    (error: unknown) => error instanceof SharedModeError && error.code === 'unknown-filter',
  );
});

test('长条带共源报告与小窗重放对上，并在工作台存储与 HTTP 上可用', async t => {
  const { setup, strip } = sample();
  const report = sharedStripReport(setup, strip, 'Bright');
  assert.equal(report.grid.width, 16);
  assert.equal(report.grid.rows, 10);
  assert.equal(report.scores.length, 160);
  assert.equal(report.summary.total, 160);
  assert.ok(report.summary['no-evidence'] >= 1); // 眩光/遮挡区仍按旧契约不可判定
  const scratchIndex = 2 * 16 + 7; // Bright 划痕种子格 (7,2)
  assert.notEqual(report.scores[scratchIndex], null);
  assert.ok(report.scores[scratchIndex]! > 3);
  assert.ok(report.uniqueSources[scratchIndex] > 0);

  const window = sharedWindowReport(setup, strip, 'Bright',
    { left: 6, top: 1, width: 4, height: 5 });
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (1 + y) * 16 + (6 + x);
      const cell = window.rows[y][x];
      assert.equal(cell.score, report.scores[i]);
      assert.equal(cell.status, report.statuses[i]);
      close(cell.readNoiseVariance, report.readNoiseVariance[i], 1e-18);
      assert.equal(cell.uniqueSources, report.uniqueSources[i]);
    }
  }
  const seed = window.rows[1][1]; // 窗口 left=6,top=1 → (7,2)
  assert.ok(seed.sources.length > 0);
  assert.ok(seed.frozen!.background.length > 0);
  assert.ok(seed.frozen!.kernelSupport.length >= 1);
  // 中心格 + 6 个留用背景邻居，每格两条光路各一个相机权重，审计表去重后 14 行。
  assert.equal(seed.frozen!.fusionWeights.length, 14);
  assert.ok(seed.frozen!.fusionWeights.every(w => w.weight > 0));
  assert.deepEqual(
    [...new Set(seed.frozen!.fusionWeights.map(w => w.camera))].sort(),
    ['Direct', 'Oblique'],
  );
  // 每个来源都以相机/原始行 tick/行列共同识别。
  assert.ok(seed.sources.every(s => /^Direct#-?\d+#r\d+c\d+$/.test(s.id) || /^Oblique#/.test(s.id)));

  // 工作台存储：登记标准标定与材料，新端点复用重放指纹校验。
  const root = mkdtempSync(join(tmpdir(), 'film-shared-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new InspectionStore(join(root, 'shared.db'));
  store.register(configuration());
  const inserted = store.insert(material());
  const stripView = store.sharedStrip('Strip', 'Bright');
  assert.equal(stripView.reportHash, inserted.reportHash);
  assert.equal(stripView.scores.length, 160);
  const cellView = store.sharedWindow('Strip', 'Bright', { left: 7, top: 2, width: 1, height: 1 });
  assert.equal(cellView.rows[0][0].x, 7);
  assert.ok(cellView.rows[0][0].sources.length > 0);
  assert.throws(() => store.sharedStrip('Strip', 'NoSuchFilter'), /没有这一响应类型/);
  store.close();

  // HTTP 路由。
  const httpStore = new InspectionStore(':memory:');
  httpStore.register(configuration());
  httpStore.insert(material());
  const server = createInspectionServer(httpStore);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    httpStore.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const stripResponse = await fetch(base + '/runs/Strip/shared?filter=Bright');
  assert.equal(stripResponse.status, 200);
  const stripJson = await stripResponse.json() as { scores: (number | null)[]; summary: { total: number } };
  assert.equal(stripJson.summary.total, 160);
  assert.equal(stripJson.scores.length, 160);
  const tileResponse = await fetch(
    base + '/runs/Strip/shared-tile?filter=Bright&left=7&top=2&width=1&height=1',
  );
  assert.equal(tileResponse.status, 200);
  const tileJson = await tileResponse.json() as { rows: { sources: unknown[] }[][] };
  assert.ok(tileJson.rows[0][0].sources.length > 0);
  const badFilter = await fetch(base + '/runs/Strip/shared?filter=Nope');
  assert.equal(badFilter.status, 400);
});

test('共源模式不改变历史默认报告：同一输入的旧分数与区域保持不变', () => {
  const setup = readSetup(configuration());
  const strip = material();
  const trace = buildSharedTrace(setup, strip);
  // 新模式的均值值必须逐格等于历史响应字段值（同一冻结链路口径）。
  const bright = trace.responses.get('Bright')!;
  for (let y = 0; y < strip.rows; y++) {
    for (let x = 0; x < setup.width; x++) {
      const i = y * setup.width + x;
      const cell = enumerateCell(trace, 'Bright', x, y);
      if (bright.field.available[i]) {
        close(cell.value!, bright.field.values[i], 1e-12);
        assert.equal(cell.legacyScore, bright.standardized[i]);
      } else {
        assert.equal(cell.status, 'no-evidence');
      }
    }
  }
});
