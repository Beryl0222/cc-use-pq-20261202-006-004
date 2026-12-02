import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { InputError, object, parseJson, strict } from './contract.js';
import { Conflict, IntegrityFailure, Missing, InspectionStore } from './store.js';

const largestBody = 12 * 1024 * 1024;

class RequestFailure extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    request.resume();
    throw new RequestFailure(415, '请求正文须使用 application/json');
  }
  const announced = Number(request.headers['content-length'] ?? 0);
  if (announced > largestBody) {
    request.resume();
    throw new RequestFailure(413, '输入材料过大');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > largestBody) {
      request.resume();
      throw new RequestFailure(413, '输入材料过大');
    }
    chunks.push(chunk);
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new InputError('JSON', '请求正文不是有效 UTF-8');
  }
  return parseJson(content);
}

function output(response: ServerResponse, status: number, data: unknown) {
  const payload = JSON.stringify(data);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(payload);
}

function routeParts(raw: string | undefined) {
  if (!raw?.startsWith('/') || raw.startsWith('//')) {
    throw new RequestFailure(400, '请求路径无效');
  }
  const target = new URL(raw, 'http://localhost');
  try {
    const parts = target.pathname.split('/').slice(1).map(decodeURIComponent);
    return { parts, query: target.searchParams };
  } catch {
    throw new RequestFailure(400, '请求路径编码无效');
  }
}

function queryArgs(query: URLSearchParams, accepted: string[]) {
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!accepted.includes(key) || seen.has(key)) {
      throw new InputError('query.' + key, '未知或重复的参数');
    }
    seen.add(key);
  }
}

function queryNumber(query: URLSearchParams, key: string, defaultValue?: number) {
  const value = query.get(key);
  if (value === null && defaultValue !== undefined) return defaultValue;
  if (value === null || !/^\d+$/.test(value)) {
    throw new InputError('query.' + key, '应为非负整数');
  }
  return Number(value);
}

function requireMethod(request: IncomingMessage, response: ServerResponse, method: string) {
  if (request.method !== method) {
    response.setHeader('allow', method);
    throw new RequestFailure(405, '请求方法不适用于此资源');
  }
}

async function handle(store: InspectionStore, request: IncomingMessage, response: ServerResponse) {
  const { parts, query } = routeParts(request.url);
  const [resource, id, action] = parts;
  if (parts.length === 1) {
    queryArgs(query, []);
    switch (resource) {
      case '':
      case 'health':
        requireMethod(request, response, 'GET');
        output(response, 200, { status: 'ready', service: 'film-inspection' });
        return;
      case 'setups': {
        requireMethod(request, response, 'POST');
        const info = store.register(await readBody(request));
        output(response, info.created ? 201 : 200, info);
        return;
      }
      case 'runs': {
        requireMethod(request, response, 'POST');
        const run = store.insert(await readBody(request));
        output(response, run.created ? 201 : 200, run);
        return;
      }
    }
  }
  if (parts.length === 2 && resource === 'setups' && id) {
    requireMethod(request, response, 'GET');
    queryArgs(query, []);
    output(response, 200, store.setupInfo(id));
    return;
  }
  if (parts.length === 3 && resource === 'setups' && id && action === 'runs') {
    requireMethod(request, response, 'GET');
    queryArgs(query, ['after', 'limit']);
    output(response, 200, store.list(id, query.get('after') ?? undefined, queryNumber(query, 'limit', 20)));
    return;
  }
  if (parts.length === 2 && resource === 'runs' && id) {
    requireMethod(request, response, 'GET');
    queryArgs(query, []);
    output(response, 200, store.report(id));
    return;
  }
  if (parts.length === 3 && resource === 'runs' && id) {
    switch (action) {
      case 'replay':
        requireMethod(request, response, 'GET');
        queryArgs(query, []);
        output(response, 200, store.replay(id));
        return;
      case 'tile':
        requireMethod(request, response, 'GET');
        queryArgs(query, ['stage', 'left', 'top', 'width', 'height']);
        output(response, 200, store.window(id, query.get('stage') ?? '', {
          left: queryNumber(query, 'left'), top: queryNumber(query, 'top'),
          width: queryNumber(query, 'width'), height: queryNumber(query, 'height'),
        }));
        return;
      case 'evidence':
        requireMethod(request, response, 'GET');
        queryArgs(query, ['filter', 'region']);
        output(response, 200, store.evidence(id, query.get('filter'), query.get('region')));
        return;
      case 'shared':
        requireMethod(request, response, 'GET');
        queryArgs(query, ['filter']);
        output(response, 200, store.sharedStrip(id, query.get('filter')));
        return;
      case 'shared-tile':
        requireMethod(request, response, 'GET');
        queryArgs(query, ['filter', 'left', 'top', 'width', 'height']);
        output(response, 200, store.sharedWindow(id, query.get('filter'), {
          left: queryNumber(query, 'left'), top: queryNumber(query, 'top'),
          width: queryNumber(query, 'width'), height: queryNumber(query, 'height'),
        }));
        return;
      case 'diagnostics':
        requireMethod(request, response, 'POST');
        queryArgs(query, []);
        output(response, 200, store.diagnostics(id, await readBody(request)));
        return;
      case 'compare': {
        requireMethod(request, response, 'POST');
        queryArgs(query, []);
        const body = object(await readBody(request), 'comparison');
        strict(body, 'comparison', ['candidate', 'limits']);
        output(response, 200, store.review(id, body.candidate, body.limits));
        return;
      }
    }
  }
  throw new RequestFailure(404, '找不到此资源');
}

function statusOf(error: unknown): number {
  if (error instanceof RequestFailure) return error.status;
  if (error instanceof InputError) return 400;
  if (error instanceof Missing) return 404;
  if (error instanceof Conflict) return 409;
  if (typeof error === 'object' && error !== null && 'errcode' in error) {
    if (error.errcode === 5 || error.errcode === 6) return 503;
  }
  return 500;
}

export function createInspectionServer(store: InspectionStore, log = console.error) {
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
    void handle(store, request, response).catch((error: unknown) => {
      const status = statusOf(error);
      request.resume();
      if (response.destroyed) return;
      if (status === 503) {
        response.setHeader('retry-after', '1');
        output(response, status, { error: '报告库暂时繁忙' });
      } else if (status < 500) {
        output(response, status, { error: (error as Error).message });
      } else {
        log(error);
        const message = error instanceof IntegrityFailure ? '留存报告未通过完整性校验' : '处理片段时发生内部错误';
        output(response, 500, { error: message });
      }
    });
  });
}
