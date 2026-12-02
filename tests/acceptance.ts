import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { material, configuration } from './fixtures.js';

const app = spawn(process.execPath, ['dist/src/server.js'], {
  env: { ...process.env, PORT: '0', FILM_DB: ':memory:' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(app, 'close');
const lines = createInterface({ input: app.stdout! });
const timeout = setTimeout(() => app.kill('SIGKILL'), 15_000);
try {
  const startup = await Promise.race([
    once(lines, 'line').then(([line]) => line as string),
    closed.then(() => { throw new Error('服务器提前退出'); }),
  ]);
  const url = startup.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(url, startup);
  for (const [route, input] of [['setups', configuration()], ['runs', material()]] as const) {
    const response: Response = await fetch(url + '/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 201);
    await response.json();
  }
  const report = await fetch(url + '/runs/Strip/replay');
  assert.equal(report.status, 200);
  const replay = await report.json() as {
    report: { responses: { measurement: { matched: number; unobservable: number } }[] };
  };
  assert.equal(replay.report.responses[0].measurement.matched, 1);
  assert.equal(replay.report.responses[0].measurement.unobservable, 1);
  assert.equal(replay.report.responses[1].measurement.matched, 1);
  console.log('已重放一段双光路合成线扫，确认亮划痕、暗划痕及眩光无法判定区。');
} finally {
  lines.close();
  app.kill('SIGTERM');
  await closed;
  clearTimeout(timeout);
}
