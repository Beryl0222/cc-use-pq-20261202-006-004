import type { Field } from './field.js';
import type { TruthMark } from './contract.js';
import type { Region } from './regions.js';
import { intersection } from './regions.js';
import type { Response } from './response.js';

export interface MarkResult {
  mark: string;
  status: 'matched' | 'missed' | 'unobservable';
  region: string | null;
  overlap: number | null;
  availablePixels: number;
  totalPixels: number;
}

interface Candidate {
  region: number;
  overlap: number;
  pixels: number;
}

interface MarkCandidates {
  mark: TruthMark;
  edges: Candidate[];
  available: number;
  size: number;
}

export interface Metrics {
  annotated: number;
  observable: number;
  matched: number;
  missed: number;
  unobservable: number;
  unmatchedRegions: string[];
  recall: number | null;
  marks: MarkResult[];
}

function prefixAvailability(field: Field): Uint32Array {
  const stride = field.width + 1;
  const prefix = new Uint32Array(stride * (field.rows + 1));
  for (let y = 0; y < field.rows; y++) {
    let inRow = 0;
    for (let x = 0; x < field.width; x++) {
      inRow += field.available[y * field.width + x];
      prefix[(y + 1) * stride + x + 1] = prefix[y * stride + x + 1] + inRow;
    }
  }
  return prefix;
}

function inspectMark(
  mark: TruthMark, regions: Region[], prefix: Uint32Array, stride: number,
): MarkCandidates {
  const [left, right] = mark.x;
  const [top, bottom] = mark.y;
  const available = prefix[bottom * stride + right] - prefix[bottom * stride + left] -
    prefix[top * stride + right] + prefix[top * stride + left];
  const size = (right - left) * (bottom - top);
  const edges: Candidate[] = [];
  if (available >= Math.ceil(size / 2)) {
    for (const [index, region] of regions.entries()) {
      const pixels = intersection(region, mark);
      if (pixels === 0) continue;
      const overlap = pixels / (size + region.pixels - pixels);
      if (overlap + 1e-12 >= mark.minimumOverlap) {
        edges.push({ region: index, overlap, pixels });
      }
    }
  }
  edges.sort((a, b) => b.overlap - a.overlap || b.pixels - a.pixels || a.region - b.region);
  return { mark, available, size, edges };
}

function allocate(marks: MarkCandidates[], regionCount: number) {
  const chosen: (Candidate | undefined)[] = Array(marks.length);
  const assigned = new Int32Array(regionCount).fill(-1);
  for (let root = 0; root < marks.length; root++) {
    const queue = [root];
    const predecessor = new Map<number, { from: number; edge: Candidate }>();
    const visitedMarks = new Set([root]);
    const visitedRegions = new Set<number>();
    let terminal: { from: number; edge: Candidate } | undefined;
    for (let head = 0; head < queue.length && !terminal; head++) {
      const from = queue[head];
      for (const edge of marks[from].edges) {
        if (visitedRegions.has(edge.region)) continue;
        visitedRegions.add(edge.region);
        const next = assigned[edge.region];
        if (next < 0) {
          terminal = { from, edge };
          break;
        }
        if (!visitedMarks.has(next)) {
          visitedMarks.add(next);
          predecessor.set(next, { from, edge });
          queue.push(next);
        }
      }
    }
    while (terminal) {
      const { from, edge } = terminal;
      chosen[from] = edge;
      assigned[edge.region] = from;
      terminal = predecessor.get(from);
    }
  }
  return { chosen, assigned };
}

export function measure(response: Response, regions: Region[], truth: TruthMark[]): Metrics {
  const marks = truth.filter(mark => mark.filter === response.filter.name);
  const prefix = marks.length ? prefixAvailability(response.field) : new Uint32Array();
  const candidates = marks.map(mark => inspectMark(mark, regions, prefix, response.field.width + 1));
  const { chosen, assigned } = allocate(candidates, regions.length);
  let matched = 0;
  let missed = 0;
  let unobservable = 0;
  const results = candidates.map(({ mark, available, size }, i): MarkResult => {
    const edge = chosen[i];
    let status: MarkResult['status'];
    if (edge) {
      matched++;
      status = 'matched';
    } else if (available >= Math.ceil(size / 2)) {
      missed++;
      status = 'missed';
    } else {
      unobservable++;
      status = 'unobservable';
    }
    return {
      mark: mark.id,
      status,
      region: edge ? regions[edge.region].id : null,
      overlap: edge?.overlap ?? null,
      availablePixels: available,
      totalPixels: size,
    };
  });
  const observable = matched + missed;
  return {
    annotated: marks.length,
    observable,
    matched,
    missed,
    unobservable,
    unmatchedRegions: regions.filter((_, i) => assigned[i] < 0).map(region => region.id),
    recall: observable === 0 ? null : matched / observable,
    marks: results,
  };
}
