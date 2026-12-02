import { InputError, identifier } from './contract.js';
import type { Camera, CameraScan, Setup, Strip, View } from './contract.js';
import { calibrate } from './calibration.js';
import type { CalibratedScan } from './calibration.js';
import { projectAxis, registerScan } from './projection.js';
import type { AxisPlan, Registered } from './projection.js';
import { fuse } from './fusion.js';
import type { Fused } from './fusion.js';
import { planBackground, residual as residualField } from './background.js';
import type { BackgroundPlan } from './background.js';
import { response } from './response.js';
import type { Response } from './response.js';
import { labelRegions } from './regions.js';
import type { Region } from './regions.js';
import { measure } from './metrics.js';
import type { Metrics } from './metrics.js';
import { Reason } from './field.js';
import type { Field } from './field.js';
import { readWindow } from './inspect.js';
import type { Window } from './inspect.js';

/**
 * 共源方差模式（shared-source-v1）。
 *
 * 历史模式（inspect / store 默认）在投影、融合、背景、卷积各阶段把网格格之间
 * 当作相互独立，方差按阶段传递。半格配准后同一条原始读数（相机 + 原始行 + 列
 * 唯一确定）会以不同交叠权重进入相邻网格格，并且同一网格值还会在背景扣除与
 * 卷积窗中被多次使用。本模块在“本次实际观测已经选定”的同一套冻结结构上，
 * 把最终标准化响应的均值重放为原始读数的固定线性组合，再按唯一来源合并系数：
 *
 *   A_t = Σ_s λ_s · X_s
 *   V_read  = Σ_s λ_s² · σ_s²                 （读数噪声，同源系数先合并）
 *   V_rough = Σ_q α_q² · R_q                  （背景本地粗糙度）
 *   V_floor = Σ_q α_q² · max(0, F - R_q)      （标定的背景方差下限契约）
 *
 * 其中 λ_s 是同一原始样本在整条链路上所有贡献路径的带符号系数之和：中心减
 * 背景造成的异号抵消、卷积窗内同号叠加都会在 λ_s 中体现。粗糙度与读数噪声
 * 分别记账，最终分数为 sign(direction) · A_t / sqrt(V_read + V_rough + V_floor)。
 *
 * 不构造全图像素方差矩阵：每个目标格只枚举其局部窗（核支撑 + 背景邻居 +
 * 投影交叠）内的来源，复杂度随局部邻域线性增长；长条带逐格调用同一函数，
 * 因此长条带输出与小窗口重放必然一致。局部展开超过保护上限或冻结结构对不
 * 上时显式报错，绝不静默回落到旧分数。
 */
export const sharedContract = 'shared-source-v1' as const;

export type SharedStatus = 'ready' | 'background-only' | 'deterministic' | 'no-evidence';

export class SharedModeError extends InputError {
  constructor(
    public readonly code: 'unknown-filter' | 'complex-evidence' | 'structure-mismatch',
    message: string,
    field = 'shared',
  ) {
    super(field, message);
    this.name = 'SharedModeError';
  }
}

export interface SourceRef {
  camera: string;
  /** 原始行的编码计数 tick（同一相机扫描内唯一） */
  tick: number;
  /** 原始行在排序后扫描行中的下标 */
  row: number;
  column: number;
}

export function sourceIdentity(ref: SourceRef): string {
  return ref.camera + '#' + ref.tick + '#r' + ref.row + 'c' + ref.column;
}

export interface SourcePathTerm {
  /** 该条贡献路径经过的阶段与权重描述，供单格重放核对 */
  chain: string;
  /** 该路径在归一化响应均值 A_t 中的带符号系数 */
  coefficient: number;
}

export interface SourceAudit extends SourceRef {
  id: string;
  /** 标定给出的该原始读数方差（强度单位平方） */
  variance: number;
  /** 合并全部同源路径后的总系数 λ_s */
  coefficient: number;
  /** λ_s² · σ_s²：进入总分母的读数噪声贡献 */
  contribution: number;
  /** Σ 各路径系数² · σ_s²：若把重复来源误当独立读数时的贡献 */
  independentContribution: number;
  paths: SourcePathTerm[];
  /** 多路径异号合并后显著缩小（差分抵消） */
  cancelling: boolean;
  /** 多路径同号合并后显著放大（卷积叠加） */
  amplifying: boolean;
}

export interface RoughnessAudit {
  q: number;
  x: number;
  y: number;
  /** 该残差格在响应均值中的归一化系数 */
  alpha: number;
  roughness: number;
  floorAdd: number;
  contribution: number;
  keptPeers: number[];
  trimmedPeers: number[];
}

export interface KernelTapAudit {
  q: number;
  x: number;
  y: number;
  horizontalTap: number;
  verticalTap: number;
  coverage: number;
  weight: number;
  alpha: number;
}

export interface FusionWeightAudit {
  cell: number;
  camera: string;
  view: View;
  rawWeight: number;
  weight: number;
  capped: boolean;
}

export interface BackgroundAudit {
  q: number;
  x: number;
  y: number;
  eligiblePeers: number[];
  keptPeers: number[];
  trimmedPeers: number[];
  peerWeights: { index: number; weight: number }[];
}

export interface FrozenStructure {
  mass: number;
  kernelSupport: KernelTapAudit[];
  fusionWeights: FusionWeightAudit[];
  background: BackgroundAudit[];
}

export interface CellSharedReport {
  x: number;
  y: number;
  filter: string;
  status: SharedStatus;
  /** 冻结链路上的响应均值 A_t（与历史响应字段值相同） */
  value: number | null;
  /** 共源核算后的标准化分数；无法标准化时为 null */
  score: number | null;
  /** 历史独立模式在同一格的分数（仅作对照，不参与新模式判定） */
  legacyScore: number | null;
  reason: number;
  supportMass: number;
  readNoiseVariance: number;
  roughnessVariance: number;
  floorVariance: number;
  totalVariance: number;
  /** V_read - Σ 路径平方传播：同源协方差项的净额（负=抵消，正=放大） */
  covarianceAdjustment: number;
  uniqueSources: number;
  leafTerms: number;
  cancellationSources: number;
  amplificationSources: number;
  sources: SourceAudit[];
  roughness: RoughnessAudit[];
  frozen: FrozenStructure | null;
}

export interface CameraTrace {
  camera: Camera;
  scan: CameraScan;
  calibrated: CalibratedScan;
  registered: Registered;
  bit: number;
  xPlan: AxisPlan;
  yPlan: AxisPlan;
}

export interface SharedTrace {
  setup: Setup;
  strip: Strip;
  width: number;
  rows: number;
  cameras: CameraTrace[];
  fusion: Fused;
  plans: BackgroundPlan[];
  residual: Field;
  peerCounts: Uint8Array;
  responses: Map<string, Response>;
}

export function buildSharedTrace(setup: Setup, strip: Strip): SharedTrace {
  if (setup.id !== strip.setup) throw new InputError('strip.setup', '片段与标定不匹配');
  const cameras: CameraTrace[] = [];
  setup.cameras.forEach((camera, index) => {
    const scan = strip.scans.find(item => item.camera === camera.id);
    if (!scan) return;
    const calibrated = calibrate(camera, scan);
    const registered = registerScan(calibrated, setup, strip, 1 << index);
    const xStarts = camera.columns.map((_, i) => camera.xOffset + i * camera.xPitch);
    const xPlan = projectAxis(xStarts, camera.xPitch, 0, 1, setup.width);
    const yPlan = projectAxis(
      calibrated.rows.map(row => row.start), setup.stride, strip.firstTick, setup.stride, strip.rows,
    );
    cameras.push({ camera, scan, calibrated, registered, bit: 1 << index, xPlan, yPlan });
  });
  const fusion = fuse(cameras.map(item => item.registered), setup, strip);
  const { value: residual, peerCounts } = residualField(fusion.consensus, setup.background);
  const plans = planBackground(fusion.consensus, setup.background);
  const responses = new Map<string, Response>();
  for (const filter of setup.filters) {
    responses.set(filter.name, response(residual, filter));
  }
  return {
    setup, strip, width: setup.width, rows: strip.rows, cameras, fusion,
    plans, residual, peerCounts, responses,
  };
}

interface Accumulator {
  ref: SourceRef;
  id: string;
  variance: number;
  rawValue: number;
  coefficient: number;
  leafSquare: number;
  pathCount: number;
  paths: SourcePathTerm[];
}

export interface EnumerateOptions {
  /** 是否携带逐来源路径与冻结结构明细（单格/小窗重放时开启） */
  detail?: boolean;
  /** 单格允许的最大叶子系数项，超过即显式失败 */
  maxLeafTerms?: number;
  /** 单格允许的最大唯一来源数 */
  maxSources?: number;
}

export const defaultMaxLeafTerms = 200_000;
export const defaultMaxSources = 50_000;

export function classifySharedScore(input: {
  gated: boolean;
  readNoiseVariance: number;
  roughnessVariance: number;
  floorVariance: number;
  value: number | null;
  direction: 'bright' | 'dark';
}): { status: SharedStatus; score: number | null; totalVariance: number } {
  const totalVariance = input.readNoiseVariance + input.roughnessVariance + input.floorVariance;
  if (!input.gated || input.value === null) {
    return { status: 'no-evidence', score: null, totalVariance };
  }
  if (!(totalVariance > 0) || !Number.isFinite(totalVariance)) {
    return { status: 'deterministic', score: null, totalVariance };
  }
  const sign = input.direction === 'dark' ? -1 : 1;
  return {
    status: input.readNoiseVariance > 0 ? 'ready' : 'background-only',
    score: (sign * input.value) / Math.sqrt(totalVariance),
    totalVariance,
  };
}

export function enumerateCell(
  trace: SharedTrace, filterName: string, x: number, y: number, options: EnumerateOptions = {},
): CellSharedReport {
  const filter = trace.setup.filters.find(item => item.name === filterName);
  if (!filter) throw new SharedModeError('unknown-filter', '没有这一响应类型：' + filterName, 'filter');
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
      x >= trace.width || y >= trace.rows) {
    throw new InputError('cell', '格位置超出网格范围');
  }
  const detail = options.detail ?? false;
  const maxLeafTerms = options.maxLeafTerms ?? defaultMaxLeafTerms;
  const maxSources = options.maxSources ?? defaultMaxSources;
  const W = trace.width;
  const H = trace.rows;
  const target = y * W + x;
  const legacy = trace.responses.get(filter.name)!;
  const residualField = trace.residual;
  const horizontal = filter.horizontal;
  const vertical = filter.vertical;
  const radiusH = (horizontal.length - 1) / 2;
  const radiusV = (vertical.length - 1) / 2;

  // 1) 按 response.ts 完全相同的包含规则确定冻结的二维核支持。
  const taps: { q: number; xx: number; yy: number; hk: number; vk: number; cov: number; w: number }[] = [];
  let mass = 0;
  for (let vi = 0; vi < vertical.length; vi++) {
    const vk = vertical[vi];
    if (vk === 0) continue;
    const yy = y + vi - radiusV;
    if (yy < 0 || yy >= H) continue;
    const rowTerms: typeof taps = [];
    for (let ki = 0; ki < horizontal.length; ki++) {
      const hk = horizontal[ki];
      if (hk === 0) continue;
      const xx = x + ki - radiusH;
      if (xx < 0 || xx >= W) continue;
      const q = yy * W + xx;
      if (!residualField.available[q]) continue;
      const cov = residualField.coverage[q];
      rowTerms.push({ q, xx, yy, hk, vk, cov, w: vk * hk * cov });
    }
    // 水平中间量在该目标列没有任何可用抽头时，整行垂直抽头被跳过。
    if (rowTerms.length === 0) continue;
    for (const term of rowTerms) {
      taps.push(term);
      mass += term.w;
    }
  }

  const reason = legacy.field.reason[target];
  const gated = legacy.field.available[target] === 1;
  const legacyScore = gated ? legacy.standardized[target] : null;
  const legacyValue = gated ? legacy.field.values[target] : null;

  const emptyReport = (status: SharedStatus): CellSharedReport => ({
    x, y, filter: filter.name, status, value: legacyValue, score: null, legacyScore, reason,
    supportMass: mass, readNoiseVariance: 0, roughnessVariance: 0, floorVariance: 0,
    totalVariance: 0, covarianceAdjustment: 0, uniqueSources: 0, leafTerms: 0,
    cancellationSources: 0, amplificationSources: 0, sources: [], roughness: [], frozen: null,
  });

  if (mass <= 0) {
    return emptyReport('no-evidence');
  }

  const accumulators = new Map<string, Accumulator>();
  let leafTerms = 0;
  // 融合权重是 (格, 相机) 的冻结属性；同一格可能经多条路径被展开，审计表去重记录。
  const fusionWeightAudit = new Map<string, FusionWeightAudit>();

  const addLeaf = (ref: SourceRef, variance: number, rawValue: number, coefficient: number, chain: string) => {
    leafTerms++;
    if (leafTerms > maxLeafTerms) {
      throw new SharedModeError('complex-evidence',
        `格 (${x},${y}) 的共享来源展开项超过上限 ${maxLeafTerms}，需缩小窗口或检查局部证据`);
    }
    const id = sourceIdentity(ref);
    let acc = accumulators.get(id);
    if (!acc) {
      if (accumulators.size >= maxSources) {
        throw new SharedModeError('complex-evidence',
          `格 (${x},${y}) 的唯一来源数超过上限 ${maxSources}`);
      }
      acc = { ref, id, variance, rawValue, coefficient: 0, leafSquare: 0, pathCount: 0, paths: [] };
      accumulators.set(id, acc);
    }
    acc.coefficient += coefficient;
    acc.leafSquare += coefficient * coefficient;
    acc.pathCount++;
    if (detail) acc.paths.push({ chain, coefficient });
  };

  const expandCameraCell = (ct: CameraTrace, ci: number, scale: number, chain: string) => {
    const cx = ci % W;
    const cy = Math.floor(ci / W);
    const sourceRows = ct.yPlan.buckets[cy] ?? [];
    const sourceColumns = ct.xPlan.buckets[cx] ?? [];
    let projectionMass = 0;
    const pairs: { row: number; column: number; weight: number }[] = [];
    for (const sy of sourceRows) {
      const row = ct.calibrated.rows[sy.index];
      for (const sx of sourceColumns) {
        if (row.reason[sx.index]) continue; // 与 registerScan 相同：无效计数不参与
        const weight = sx.mass * sy.mass;
        projectionMass += weight;
        pairs.push({ row: sy.index, column: sx.index, weight });
      }
    }
    if (projectionMass <= 0) {
      throw new SharedModeError('structure-mismatch', `相机 ${ct.camera.id} 格 ${ci} 没有有效投影来源`);
    }
    for (const pair of pairs) {
      const row = ct.calibrated.rows[pair.row];
      const ref: SourceRef = {
        camera: ct.camera.id,
        tick: ct.scan.rows[pair.row]?.tick ?? row.start,
        row: pair.row,
        column: pair.column,
      };
      const coefficient = scale * (pair.weight / projectionMass);
      addLeaf(
        ref, row.variance[pair.column], row.values[pair.column], coefficient,
        chain + ` -> projection r=${pair.row} tick=${ref.tick} c=${pair.column} ` +
          `overlap=${pair.weight}/${projectionMass}`,
      );
    }
  };

  const expandView = (view: View, ci: number, scale: number, chain: string) => {
    const weights: { ct: CameraTrace; raw: number; w: number; capped: boolean }[] = [];
    let weightSum = 0;
    for (const ct of trace.cameras) {
      if (ct.camera.view !== view) continue;
      const data = ct.registered.field;
      if (!data.available[ci]) continue;
      const rawWeight = ct.camera.trust * data.coverage[ci] / data.variance[ci];
      const cap = trace.setup.fusion.maximumWeight;
      const w = Math.min(cap, rawWeight);
      weights.push({ ct, raw: rawWeight, w, capped: rawWeight > cap + 1e-15 });
      weightSum += w;
    }
    if (weightSum === 0) {
      throw new SharedModeError('structure-mismatch', `共识格 ${ci} 的 ${view} 光路没有可用融合权重`);
    }
    if (detail) {
      for (const item of weights) {
        const key = ci + '|' + item.ct.camera.id;
        if (!fusionWeightAudit.has(key)) {
          fusionWeightAudit.set(key, {
            cell: ci, camera: item.ct.camera.id, view, rawWeight: item.raw,
            weight: item.w, capped: item.capped,
          });
        }
      }
    }
    for (const item of weights) {
      expandCameraCell(item.ct, ci, scale * (item.w / weightSum),
        chain + ` -> fusion ${view}:${item.ct.camera.id} weight=${item.w}/${weightSum}`);
    }
  };

  const expandConsensus = (ci: number, scale: number, chain: string) => {
    if (trace.fusion.consensus.available[ci] !== 1) {
      throw new SharedModeError('structure-mismatch',
        `重放目标 (${x},${y}) 时引用了不可用共识格 ${ci}，拒绝猜测方差`);
    }
    const direct = trace.fusion.views.direct.available[ci] === 1;
    const oblique = trace.fusion.views.oblique.available[ci] === 1;
    const conflict = (trace.fusion.consensus.reason[ci] & Reason.Disagreement) !== 0;
    if (direct && oblique && !conflict) {
      expandView('direct', ci, scale * 0.5, chain + ' -> consensus equal-average direct+oblique');
      expandView('oblique', ci, scale * 0.5, chain + ' -> consensus equal-average direct+oblique');
    } else if (direct) {
      expandView('direct', ci, scale, chain + ' -> consensus direct-only');
    } else if (oblique) {
      expandView('oblique', ci, scale, chain + ' -> consensus oblique-only');
    } else {
      throw new SharedModeError('structure-mismatch', `共识格 ${ci} 缺少可用光路`);
    }
  };

  const roughnessAudit: RoughnessAudit[] = [];
  const backgroundAudit: BackgroundAudit[] = [];
  const kernelAudit: KernelTapAudit[] = [];
  let roughnessVariance = 0;
  let floorVariance = 0;
  const floor = trace.setup.background.varianceFloor;

  for (const tap of taps) {
    const alpha = tap.w / mass;
    if (detail) {
      kernelAudit.push({
        q: tap.q, x: tap.xx, y: tap.yy, horizontalTap: tap.hk, verticalTap: tap.vk,
        coverage: tap.cov, weight: tap.w, alpha,
      });
    }
    // 中心残差 Z_q = C_q - B_q 中的 +C_q。
    expandConsensus(tap.q, alpha,
      `response tap center (${tap.xx},${tap.yy}) h=${tap.hk} v=${tap.vk} alpha=${alpha}`);
    const plan: BackgroundPlan | undefined = trace.plans[tap.q];
    if (!plan?.fit) {
      throw new SharedModeError('structure-mismatch',
        `卷积支持格 (${tap.xx},${tap.yy}) 的背景拟合缺失，冻结结构与背景阶段不一致`);
    }
    // 背景水平加权均值 B_q = Σ (cov_p / W_q) C_p；同一批冻结留用邻居。
    for (const peer of plan.kept) {
      const b = peer.coverage / plan.weight;
      expandConsensus(peer.index, -alpha * b,
        `background subtract q=(${tap.xx},${tap.yy}) peer=(${peer.index % W},${Math.floor(peer.index / W)}) b=${b}`);
    }
    const floorAdd = Math.max(0, floor - plan.roughness);
    roughnessVariance += alpha * alpha * plan.roughness;
    floorVariance += alpha * alpha * floorAdd;
    if (detail) {
      roughnessAudit.push({
        q: tap.q, x: tap.xx, y: tap.yy, alpha, roughness: plan.roughness, floorAdd,
        contribution: alpha * alpha * (plan.roughness + floorAdd),
        keptPeers: plan.kept.map(item => item.index),
        trimmedPeers: plan.trimmed.map(item => item.index),
      });
      backgroundAudit.push({
        q: tap.q, x: tap.xx, y: tap.yy,
        eligiblePeers: plan.peers.map(item => item.index),
        keptPeers: plan.kept.map(item => item.index),
        trimmedPeers: plan.trimmed.map(item => item.index),
        peerWeights: plan.kept.map(item => ({ index: item.index, weight: item.coverage / plan.weight })),
      });
    }
  }

  // 2) 合并唯一来源并计算分解。
  let readNoiseVariance = 0;
  let independentTrace = 0;
  let valueEnumerated = 0;
  let cancellationSources = 0;
  let amplificationSources = 0;
  const audits: SourceAudit[] = [];
  for (const acc of accumulators.values()) {
    const contribution = acc.coefficient * acc.coefficient * acc.variance;
    const independentContribution = acc.leafSquare * acc.variance;
    readNoiseVariance += contribution;
    independentTrace += independentContribution;
    valueEnumerated += acc.coefficient * acc.rawValue;
    const cancelling = acc.pathCount > 1 &&
      acc.coefficient * acc.coefficient < acc.leafSquare * (1 - 1e-9);
    const amplifying = acc.pathCount > 1 &&
      acc.coefficient * acc.coefficient > acc.leafSquare * (1 + 1e-9);
    if (cancelling) cancellationSources++;
    if (amplifying) amplificationSources++;
    if (detail) {
      audits.push({
        ...acc.ref, id: acc.id, variance: acc.variance, coefficient: acc.coefficient,
        contribution, independentContribution, paths: acc.paths, cancelling, amplifying,
      });
    }
  }
  audits.sort((a, b) => b.contribution - a.contribution || a.id.localeCompare(b.id));

  // 3) 系数重放必须复现冻结链路上的响应均值，否则结构理解有误，显式失败。
  if (gated && legacyValue !== null) {
    const scale = Math.max(1, Math.abs(legacyValue));
    if (Math.abs(valueEnumerated - legacyValue) > 1e-8 * scale) {
      throw new SharedModeError('structure-mismatch',
        `格 (${x},${y}) 来源系数重放均值 ${valueEnumerated} 与冻结响应值 ${legacyValue} 不一致`);
    }
  }

  const classification = classifySharedScore({
    gated, readNoiseVariance, roughnessVariance, floorVariance,
    value: legacyValue, direction: filter.direction,
  });

  return {
    x, y, filter: filter.name,
    status: classification.status,
    value: legacyValue,
    score: classification.score,
    legacyScore,
    reason,
    supportMass: mass,
    readNoiseVariance,
    roughnessVariance,
    floorVariance,
    totalVariance: classification.totalVariance,
    covarianceAdjustment: readNoiseVariance - independentTrace,
    uniqueSources: accumulators.size,
    leafTerms,
    cancellationSources,
    amplificationSources,
    sources: audits,
    roughness: roughnessAudit,
    frozen: detail ? {
      mass, kernelSupport: kernelAudit, fusionWeights: [...fusionWeightAudit.values()], background: backgroundAudit,
    } : null,
  };
}

export interface SharedStripReport {
  mode: typeof sharedContract;
  contract: string;
  filter: { name: string; direction: 'bright' | 'dark' };
  grid: { width: number; rows: number };
  scores: (number | null)[];
  statuses: SharedStatus[];
  values: (number | null)[];
  legacyScores: (number | null)[];
  readNoiseVariance: number[];
  roughnessVariance: number[];
  floorVariance: number[];
  totalVariance: number[];
  uniqueSources: number[];
  leafTerms: number[];
  covarianceAdjustment: number[];
  summary: {
    total: number;
    ready: number;
    'background-only': number;
    deterministic: number;
    'no-evidence': number;
    cancellationCells: number;
    amplificationCells: number;
    maxUniqueSources: number;
    maxLeafTerms: number;
  };
  regions: Region[];
  measurement: Metrics;
}

/** 长条带逐格枚举：每格独立局部展开，无全图矩阵；与小窗调用同一函数。 */
export function sharedStripReport(setup: Setup, strip: Strip, filterName: string): SharedStripReport {
  const trace = buildSharedTrace(setup, strip);
  const filter = setup.filters.find(item => item.name === filterName);
  if (!filter) throw new SharedModeError('unknown-filter', '没有这一响应类型：' + filterName, 'filter');
  const total = trace.width * trace.rows;
  const scores: (number | null)[] = new Array(total).fill(null);
  const statuses: SharedStatus[] = new Array(total);
  const values: (number | null)[] = new Array(total).fill(null);
  const legacyScores: (number | null)[] = new Array(total).fill(null);
  const readNoiseVariance: number[] = new Array(total).fill(0);
  const roughnessVariance: number[] = new Array(total).fill(0);
  const floorVariance: number[] = new Array(total).fill(0);
  const totalVariance: number[] = new Array(total).fill(0);
  const uniqueSources: number[] = new Array(total).fill(0);
  const leafTerms: number[] = new Array(total).fill(0);
  const covarianceAdjustment: number[] = new Array(total).fill(0);
  const summary = {
    total, ready: 0, 'background-only': 0, deterministic: 0, 'no-evidence': 0,
    cancellationCells: 0, amplificationCells: 0, maxUniqueSources: 0, maxLeafTerms: 0,
  };
  const sharedStandardized = new Float64Array(total);
  for (let y = 0; y < trace.rows; y++) {
    for (let x = 0; x < trace.width; x++) {
      const i = y * trace.width + x;
      const cell = enumerateCell(trace, filterName, x, y, { detail: false });
      scores[i] = cell.score;
      statuses[i] = cell.status;
      values[i] = cell.value;
      legacyScores[i] = cell.legacyScore;
      readNoiseVariance[i] = cell.readNoiseVariance;
      roughnessVariance[i] = cell.roughnessVariance;
      floorVariance[i] = cell.floorVariance;
      totalVariance[i] = cell.totalVariance;
      uniqueSources[i] = cell.uniqueSources;
      leafTerms[i] = cell.leafTerms;
      covarianceAdjustment[i] = cell.covarianceAdjustment;
      summary[cell.status]++;
      if (cell.cancellationSources > 0) summary.cancellationCells++;
      if (cell.amplificationSources > 0) summary.amplificationCells++;
      summary.maxUniqueSources = Math.max(summary.maxUniqueSources, cell.uniqueSources);
      summary.maxLeafTerms = Math.max(summary.maxLeafTerms, cell.leafTerms);
      sharedStandardized[i] = cell.score === null ? Number.NEGATIVE_INFINITY : cell.score;
    }
  }
  // 用共源分数复用同一套四连通区域与真值度量契约。
  const legacyResponse = trace.responses.get(filter.name)!;
  const sharedResponse: Response = {
    field: legacyResponse.field,
    standardized: sharedStandardized,
    filter,
  };
  const regions = labelRegions(sharedResponse);
  const measurement = measure(sharedResponse, regions, strip.truth);
  return {
    mode: sharedContract,
    contract: 'raw-source-linear-enumeration-v1',
    filter: { name: filter.name, direction: filter.direction },
    grid: { width: trace.width, rows: trace.rows },
    scores, statuses, values, legacyScores,
    readNoiseVariance, roughnessVariance, floorVariance, totalVariance,
    uniqueSources, leafTerms, covarianceAdjustment, summary, regions, measurement,
  };
}

export interface SharedWindowReport {
  mode: typeof sharedContract;
  contract: string;
  filter: { name: string; direction: 'bright' | 'dark' };
  window: Window;
  rows: CellSharedReport[][];
}

/** 小窗口重放：窗口内每格携带逐来源系数路径与冻结结构明细。 */
export function sharedWindowReport(
  setup: Setup, strip: Strip, filterName: string, rawWindow: unknown,
): SharedWindowReport {
  const trace = buildSharedTrace(setup, strip);
  const window = readWindow(rawWindow, { width: setup.width, rows: strip.rows });
  const rows: CellSharedReport[][] = [];
  for (let y = window.top; y < window.top + window.height; y++) {
    const row: CellSharedReport[] = [];
    for (let x = window.left; x < window.left + window.width; x++) {
      row.push(enumerateCell(trace, filterName, x, y, { detail: true }));
    }
    rows.push(row);
  }
  const filter = setup.filters.find(item => item.name === filterName)!;
  return {
    mode: sharedContract,
    contract: 'raw-source-linear-enumeration-v1',
    filter: { name: filter.name, direction: filter.direction },
    window, rows,
  };
}

/** 供 HTTP/CLI 校验过滤器名的小助手。 */
export function requireFilterName(value: unknown): string {
  return identifier(value, 'filter');
}
