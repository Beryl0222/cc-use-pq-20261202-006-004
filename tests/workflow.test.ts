import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { inspect, tile } from '../src/inspect.js';
import { opticalDiagnostics } from '../src/diagnostics.js';
import { regionEvidence } from '../src/evidence.js';
import { compare } from '../src/compare.js';
import { readSetup } from '../src/setup.js';
import { createInspectionServer } from '../src/http.js';
import { Conflict, IntegrityFailure, InspectionStore } from '../src/store.js';
import { sample, material, configuration, diagnosticOptions, limits } from './fixtures.js';

test('known scratches are detected; glare and missing measurements retain their distinct meanings', () => {
  const { setup, strip } = sample();
  const result = inspect(setup, strip);
  const [bright, dark] = result.report.responses;
  assert.deepEqual(bright.regions.map(item => item.bounds), [{ x: [7, 8], y: [2, 5] }]);
  assert.deepEqual(dark.regions.map(item => item.bounds), [{ x: [11, 12], y: [6, 8] }]);
  assert.equal(bright.measurement.matched, 1);
  assert.equal(bright.measurement.unobservable, 1);
  assert.equal(bright.measurement.missed, 0);
  assert.equal(dark.measurement.recall, 1);
  assert.equal(result.report.opticalAgreement.paired, 153);
  assert.equal(result.report.opticalAgreement.disputed, 3);
  assert.equal(result.report.opticalAgreement.columns[13].directOnly, 4);
  assert.equal(result.report.opticalAgreement.columns[13].changes, 2);
  const rawWindow = { left: 2, top: 5, width: 1, height: 3 };
  const grid = tile(result, 'consensus', rawWindow);
  assert.deepEqual(grid.rows.map(row => row[0].value), [null, null, null]);
  assert.deepEqual(grid.rows.map(row => row[0].tick), [150, 160, 170]);
  assert.deepEqual(grid.rows.map(row => row[0].cameraMask), [3, 3, 3]);
  const stage = tile(result, 'direct', rawWindow);
  assert.equal(stage.rows[0][0].value, 0.65);
  assert.throws(() => tile(result, 'unknown', rawWindow), /没有这一/);
  assert.throws(() => tile(result, 'direct', { ...rawWindow, width: 15 }), /有限数/);
  const scratch = tile(result, 'response:Bright', { left: 7, top: 2, width: 1, height: 1 });
  assert.ok(scratch.rows[0][0].score! > 5);
  assert.equal(scratch.unit, 'residual');
});

test('optical diagnostics reports persistent disputes separately from a one-view-only gap', () => {
  const { setup, strip } = sample();
  const result = inspect(setup, strip);
  const diagnostics = opticalDiagnostics(result, diagnosticOptions);
  assert.deepEqual(diagnostics.intervals.map(item => [item.column, item.kind, item.firstTick, item.endTick]), [
    [2, 'disagreement', 150, 180], [13, 'direct-only', 130, 170],
  ]);
  assert.equal(diagnostics.rows[5].disagreement, 1);
  assert.equal(diagnostics.rows[5].directOnly, 1);
  assert.equal(diagnostics.columns[2].medianDifference, 0);
  assert.equal(diagnostics.columns[2].count, 10);
  assert.equal(diagnostics.columns[13].count, 6);
  const three = { left: 2, top: 5, width: 1, height: 3 };
  const narrowed = opticalDiagnostics(result, { ...diagnosticOptions, window: three });
  assert.equal(narrowed.columns[0].status, 'direct-higher');
  assert.ok(Math.abs(narrowed.columns[0].medianDifference! - 0.15) < 1e-12);
  assert.equal(narrowed.rows[0].status, 'insufficient');
  const region = result.report.responses[0].regions[0];
  const evidence = regionEvidence(result, 'Bright', region.id);
  assert.equal(evidence.overlap.paired, 3);
  assert.equal(evidence.overlap.rms, 0);
  assert.equal(evidence.firstTick, 120);
  assert.equal(evidence.endTick, 150);
  assert.deepEqual(evidence.cameras.map(item => item.contributed), [3, 3]);
  assert.ok(evidence.cameras.every(item => Math.abs(item.meanIntensity! - 0.7) < 1e-12));
});

test('replay comparison gates lost support, limits score drift, and distinguishes missing truth', () => {
  const { setup, strip } = sample();
  const baseline = compare(setup, { ...setup, id: 'Same' }, strip, limits);
  assert.equal(baseline.withinLimits, true);
  assert.ok(baseline.stages.every(stage => stage.rmse === 0));
  assert.deepEqual(baseline.responses.map(group => group.matches[0].overlap), [1, 1]);
  const changed = structuredClone(setup);
  changed.id = 'Candidate';
  changed.fusion.disagreement = 0.01;
  for (const camera of changed.cameras) {
    camera.columns[7].enabled = false;
  }
  const review = compare(setup, changed, strip, limits);
  assert.equal(review.withinLimits, false);
  assert.ok(review.breaches.some(item => item.stage === 'consensus' && item.code === 'availability-loss'));
  assert.ok(review.breaches.some(item => item.stage === 'response:Bright' && item.code === 'accepted-truth-lost'));
  assert.equal(review.stages.find(item => item.name === 'consensus')!.columns[7].lost, 10);
  assert.deepEqual(review.responses[0].lost, baseline.responses[0].matches.map(item => item.before));
  assert.equal(review.responses[0].truthTransitions[0].after, 'unobservable');
  assert.throws(() => compare(setup, { ...changed, stride: 20 }, strip, limits), /物理网格/);
  const other = readSetup({ ...changed, filters: changed.filters.slice(1) });
  assert.throws(() => compare(setup, other, strip, limits), /类型集合/);
});

test('persisted reports are idempotent across handles and replay stable after restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'runs.db');
  const store = new InspectionStore(path);
  const other = new InspectionStore(path);
  const config = configuration();
  const original = store.register(config);
  assert.equal(original.created, true);
  const setupRetry = other.register({ ...config, cameras: [...config.cameras].reverse() });
  assert.equal(setupRetry.created, false);
  assert.equal(setupRetry.hash, original.hash);
  assert.throws(() => other.register({ ...config, stride: 11 }), Conflict);
  const raw = material();
  assert.throws(() => store.insert({ ...raw, setup: 'Unknown' }), /找不到标定/);
  assert.throws(() => store.insert({ ...raw, truth: [{ ...raw.truth[0], x: [1, 1] }] }), /必须非空/);
  const inserted = store.insert(raw);
  assert.equal(inserted.created, true);
  const retry = other.insert({ ...raw, scans: [...raw.scans].reverse() });
  assert.equal(retry.created, false);
  assert.equal(retry.reportHash, inserted.reportHash);
  assert.throws(() => other.insert({ ...raw, firstTick: 105 }), Conflict);
  assert.deepEqual(store.setupInfo('Film').config, config);
  assert.ok(inserted.reportHash.match(/^[0-9a-f]{64}$/));
  for (const id of ['Beta', 'Alpha', 'Last']) store.insert({ ...raw, id });
  const a = other.list('Film', undefined, 2);
  assert.deepEqual(a.items.map(item => item.id), ['Alpha', 'Beta']);
  assert.equal(a.next, 'Beta');
  const b = store.list('Film', a.next, 2);
  assert.deepEqual(b.items.map(item => item.id), ['Last', 'Strip']);
  assert.equal(b.next, null);
  other.close();
  store.close();
  const resumed = new InspectionStore(path);
  assert.deepEqual(resumed.replay(raw.id), resumed.report(raw.id));
  assert.equal(resumed.replay(raw.id).reportHash, inserted.reportHash);
  const diagnostic = resumed.diagnostics(raw.id, diagnosticOptions);
  assert.equal(diagnostic.inputHash, inserted.inputHash);
  resumed.close();
});

test('corrupted retained report and different database versions fail closed', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'runs.db');
  const store = new InspectionStore(path);
  store.register(configuration());
  store.insert(material());
  const external = new DatabaseSync(path);
  external.prepare('UPDATE runs SET report = ? WHERE id = ?').run('{}', 'Strip');
  assert.throws(() => store.report('Strip'), IntegrityFailure);
  assert.throws(() => store.insert(material()), /指纹/);
  assert.throws(() => store.window('Strip', 'direct', diagnosticOptions.window), /指纹/);
  external.exec('PRAGMA user_version = 19');
  store.close();
  assert.throws(() => new InspectionStore(path), /不同版本/);
  external.close();
});

test('HTTP validates method, data and query fields and serves the saved computation', async t => {
  const db = new InspectionStore(':memory:');
  const server = createInspectionServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string) => fetch(base + path);
  const post = (path: string, value: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const ready = await get('/health');
  assert.equal(ready.status, 200);
  assert.equal((await ready.json() as { status: string }).status, 'ready');
  const wrong = await get('/runs');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  const unsupported = await fetch(base + '/setups', { method: 'POST', body: '{}' });
  assert.equal(unsupported.status, 415);
  const malformed = await fetch(base + '/setups', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await post('/runs', material())).status, 404);
  assert.equal((await post('/setups', configuration())).status, 201);
  assert.equal((await post('/setups', configuration())).status, 200);
  const posted = await post('/runs', material());
  assert.equal(posted.status, 201);
  const result = await posted.json() as ReturnType<InspectionStore['insert']>;
  assert.equal(result.report.responses[0].measurement.matched, 1);
  assert.equal((await post('/runs', { ...material(), firstTick: 101 })).status, 409);
  const page = await get('/setups/Film/runs?limit=1');
  assert.equal(page.status, 200);
  const listing = await page.json() as ReturnType<InspectionStore['list']>;
  assert.equal(listing.items[0].reportHash, result.reportHash);
  const replay = await get('/runs/Strip/replay');
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json() as typeof result).report, result.report);
  const badParam = await get('/runs/Strip/tile?left=0&left=1');
  assert.equal(badParam.status, 400);
  const queried = await get('/runs/Strip/tile?stage=consensus&left=2&top=5&width=1&height=1');
  assert.equal(queried.status, 200);
  const window = await queried.json() as ReturnType<InspectionStore['window']>;
  assert.equal(window.rows[0][0].value, null);
  assert.equal((await get('/runs/Strip/evidence?filter=Bright&region=Bright-39')).status, 200);
  assert.equal((await post('/runs/Strip/diagnostics', diagnosticOptions)).status, 200);
  const reviewed = await post('/runs/Strip/compare', { candidate: 'Film', limits });
  assert.equal(reviewed.status, 200);
  assert.equal((await reviewed.json() as { withinLimits: boolean }).withinLimits, true);
});
