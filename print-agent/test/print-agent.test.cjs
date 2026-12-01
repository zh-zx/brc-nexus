// v2.19 包 D：print-agent 加固回归测试（先红后绿）。
// 覆盖：配置解析（env/文件/默认值、WS token 拼接）、重连退避、串行打印队列、
// 状态回写鉴权（原生 fetch + Bearer）、红线 3 静态守卫（禁 nodeIntegration/executeJavaScript/node-fetch）。
// 运行：cd print-agent && node --test test/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 配置解析 ----------

test('D-1 配置：环境变量优先于配置文件，默认 serverUrl 可用', () => {
  const { loadConfig } = require('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ serverUrl: 'http://file-host:7800', token: 'file-token' }));

  const fromEnv = loadConfig({ env: { BRC_SERVER_URL: 'http://env-host:7800', BRC_AGENT_TOKEN: 'env-token' }, files: [file] });
  assert.equal(fromEnv.serverUrl, 'http://env-host:7800');
  assert.equal(fromEnv.token, 'env-token');

  const fromFile = loadConfig({ env: {}, files: [file] });
  assert.equal(fromFile.serverUrl, 'http://file-host:7800');
  assert.equal(fromFile.token, 'file-token');
  assert.equal(fromFile.tokenConfigured, true);

  const defaults = loadConfig({ env: {}, files: [] });
  assert.equal(defaults.serverUrl, 'http://localhost:7800');
  assert.equal(defaults.token, '');
  assert.equal(defaults.tokenConfigured, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('D-2 配置：WS URL 携带 URL 编码 token；无 token 时不带查询串', () => {
  const { buildWsUrl } = require('../src/config.js');
  const ws1 = buildWsUrl('http://192.168.1.10:7800', 'a b&c/中');
  assert.equal(ws1, `ws://192.168.1.10:7800/ws/print-agent?token=${encodeURIComponent('a b&c/中')}`);
  const ws2 = buildWsUrl('https://brc.local:7800', '');
  assert.equal(ws2, 'wss://brc.local:7800/ws/print-agent');
});

test('D-3 配置：损坏的配置文件不致崩溃，回退默认值', () => {
  const { loadConfig } = require('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-cfg-bad-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{not json');
  const cfg = loadConfig({ env: {}, files: [file] });
  assert.equal(cfg.serverUrl, 'http://localhost:7800');
  assert.equal(cfg.tokenConfigured, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 重连退避 ----------

test('D-4 重连退避：1s 起指数增长，30s 封顶', () => {
  const { nextReconnectDelay } = require('../src/backoff.js');
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 10].map((n) => nextReconnectDelay(n)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000],
  );
});

// ---------- 串行打印队列 ----------

test('D-5 打印队列：严格串行，前一任务结束才启动下一任务', async () => {
  const { createSerialQueue } = require('../src/queue.js');
  let active = 0;
  let maxActive = 0;
  const order = [];
  const queue = createSerialQueue(async (job) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`start-${job}`);
    await sleep(15);
    order.push(`end-${job}`);
    active -= 1;
  });
  queue.push('a');
  queue.push('b');
  queue.push('c');
  await queue.onIdle();
  assert.equal(maxActive, 1, '同一时刻只允许一个打印任务');
  assert.deepEqual(order, ['start-a', 'end-a', 'start-b', 'end-b', 'start-c', 'end-c']);
});

test('D-6 打印队列：单任务失败不阻塞后续任务，错误经 onError 上报', async () => {
  const { createSerialQueue } = require('../src/queue.js');
  const seen = [];
  const errors = [];
  const queue = createSerialQueue(
    async (job) => {
      if (job === 'bad') throw new Error('boom');
      seen.push(job);
    },
    (err, job) => errors.push(`${job}:${err.message}`),
  );
  queue.push('bad');
  queue.push('ok');
  await queue.onIdle();
  assert.deepEqual(seen, ['ok']);
  assert.deepEqual(errors, ['bad:boom']);
});

// ---------- 状态回写（原生 fetch + token） ----------

test('D-7 回写：POST /api/print/update 携带 Bearer 与 JSON body', async () => {
  const { createServerApi } = require('../src/serverApi.js');
  const calls = [];
  const api = createServerApi({
    serverUrl: 'http://127.0.0.1:7800',
    token: 'sec-agent-token',
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200 }; },
  });
  const res = await api.updateJob({ jobId: 'j-1', status: 'completed', error: null });
  assert.equal(res.ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:7800/api/print/update');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer sec-agent-token');
  assert.equal(calls[0].opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { jobId: 'j-1', status: 'completed', error: null });
});

test('D-8 回写：未配置 token 时不发 Authorization；401 如实返回', async () => {
  const { createServerApi } = require('../src/serverApi.js');
  const calls = [];
  const api = createServerApi({
    serverUrl: 'http://127.0.0.1:7800',
    token: '',
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return { ok: false, status: 401 }; },
  });
  const res = await api.updateJob({ jobId: 'j-2', status: 'error', error: 'no printer' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.equal(calls[0].opts.headers.authorization, undefined, '无 token 不应发送鉴权头');
});

// ---------- 红线 3 静态守卫 ----------

test('D-9 红线 3：Electron 窗口禁用 nodeIntegration、启用 contextIsolation/sandbox，且无 executeJavaScript 拼接', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(!/nodeIntegration\s*:\s*true/.test(src), 'main.js 不得开启 nodeIntegration');
  assert.ok(!/contextIsolation\s*:\s*false/.test(src), 'main.js 不得关闭 contextIsolation');
  assert.ok(!/executeJavaScript\s*\(/.test(src), 'main.js 不得使用 executeJavaScript');
  const sandboxCount = (src.match(/sandbox\s*:\s*true/g) || []).length;
  assert.ok(sandboxCount >= 2, `主窗口与打印窗口都应开启 sandbox（当前 ${sandboxCount} 处）`);
  assert.ok(/javascript\s*:\s*false/.test(src), '打印窗口应禁用 JavaScript（标签为纯静态 HTML）');
});

test('D-10 红线 3：不依赖未安装的 node-fetch，preload 与 UI 文件齐备', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(!/node-fetch/.test(src), 'main.js 不得再引用 node-fetch');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.dependencies || !pkg.dependencies['node-fetch'], 'package.json 不得声明 node-fetch');
  for (const f of ['preload.js', 'ui/index.html', 'ui/renderer.js', 'src/config.js', 'src/queue.js', 'src/backoff.js', 'src/serverApi.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `缺少文件 ${f}`);
  }
});
