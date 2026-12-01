// v2.19 红线收口回归测试（2026-12-01）：
//   R4  /uploads 不再匿名静态托管；附件下载必须走鉴权接口 + nosniff
//   R5  SQL 控制台只读：任何写语句一律拒绝且数据不变
//   R7  GET 路由禁止写 sys_message；提醒由后台扫描器生成（同日去重）
//   R9  CAST(x AS REAL) 前排除 NULL / '' / 非数字，空值不得被当成 0
//
// 运行：cd server && node --test test/redline.test.mjs
// 与 p0.test.mjs 同范式：环境变量必须在任何 connection.js 引用之前设置，使用临时隔离库。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- 环境必须在任何引用 connection.js 的模块 import 之前设置 ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-redline-'));
process.env.BRC_DB_PATH = path.join(tmpDir, 'brc.db');
process.env.BRC_LOG_LEVEL = 'silent';
process.env.BRC_PORT = '0';

const { initDb, run, get, closeDb } = await import('../src/db/connection.js');
const { runMigrations } = await import('../src/db/schema.js');
const { buildApp } = await import('../src/index.js');

const UPLOAD_DIR = path.join(__dirname, '../data/uploads');

let app;
let adminToken;

const auth = () => ({ authorization: `Bearer ${adminToken}` });

before(async () => {
  initDb();
  runMigrations();
  app = await buildApp({});
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { username: 'admin', password: 'admin123', displayName: 'Admin' },
  });
  assert.equal(res.statusCode, 200, `管理员初始化失败: ${res.body}`);
  adminToken = res.json().token;
});

after(() => {
  try { if (app) app.close(); } catch { /* ignore */ }
  try { closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---- R4：附件下载鉴权 ----
test('R4 /uploads 静态托管关闭；下载接口匿名 401、登录 200 + nosniff', async () => {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const uniq = `rl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stored = `${uniq}.txt`;
  const fullPath = path.join(UPLOAD_DIR, stored);
  fs.writeFileSync(fullPath, 'hello-redline');
  run(
    'INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by) VALUES (?,?,?,?,?,?)',
    [uniq, 'redline.txt', stored, 'text/plain', 13, 'admin'],
  );
  try {
    // 旧静态路径不得再匿名可读（预修复时返回 200 文件内容）
    const anonOld = await app.inject({ method: 'GET', url: `/uploads/${stored}` });
    assert.notEqual(anonOld.statusCode, 200, '旧 /uploads 静态路径不得再匿名可读');

    // 新下载接口：匿名 401
    const anonNew = await app.inject({ method: 'GET', url: `/api/uploads/file/${stored}` });
    assert.equal(anonNew.statusCode, 401, `下载接口匿名应 401，实际 ${anonNew.statusCode}`);

    // 登录后 200 + nosniff + 正确 MIME + attachment
    const ok = await app.inject({ method: 'GET', url: `/api/uploads/file/${stored}`, headers: auth() });
    assert.equal(ok.statusCode, 200, `登录下载应 200，实际 ${ok.statusCode}: ${ok.body}`);
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.ok(String(ok.headers['content-type']).startsWith('text/plain'), `Content-Type 应为 text/plain，实际 ${ok.headers['content-type']}`);
    assert.ok(String(ok.headers['content-disposition']).includes('attachment'), '非图片/PDF 应以 attachment 下载');
    assert.equal(ok.body, 'hello-redline');

    // DB 中无记录的文件不得按磁盘路径读取
    const miss = await app.inject({ method: 'GET', url: '/api/uploads/file/no-such-file.txt', headers: auth() });
    assert.equal(miss.statusCode, 404);
  } finally {
    try { fs.unlinkSync(fullPath); } catch { /* ignore */ }
    run('DELETE FROM upload_file WHERE id = ?', [uniq]);
  }
});

// ---- R5：SQL 控制台只读 ----
test('R5 SQL 控制台拒绝一切写语句，SELECT 仍可用', async () => {
  run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('test.redline', 'keep')");
  const res = await app.inject({
    method: 'POST',
    url: '/api/dbadmin/query',
    headers: auth(),
    payload: { sql: "UPDATE app_setting SET value = 'hacked' WHERE key = 'test.redline'", confirm: true },
  });
  assert.ok([400, 403].includes(res.statusCode), `写语句应被拒绝，实际 ${res.statusCode}: ${res.body}`);
  const row = get("SELECT value FROM app_setting WHERE key = 'test.redline'");
  assert.equal(row && row.value, 'keep', '写语句不得修改数据');

  const sel = await app.inject({
    method: 'POST',
    url: '/api/dbadmin/query',
    headers: auth(),
    payload: { sql: 'SELECT COUNT(*) AS c FROM app_setting' },
  });
  assert.equal(sel.statusCode, 200);
  assert.equal(sel.json().kind, 'read');
  run("DELETE FROM app_setting WHERE key = 'test.redline'");
});

// ---- R7：GET 禁写，提醒改由扫描器生成 ----
test('R7 四个提醒 GET 只读；扫描器生成消息且同日去重', async () => {
  const adminId = get("SELECT id FROM user WHERE username = 'admin'").id;
  run("INSERT INTO operation_step_def (id, module, code, step_no, title, due_days, sort_order) VALUES ('rl-step', 'tissue_culture', 'rl_init', 1, 'RL Init', 1, 0)");
  run(
    "INSERT INTO operation_record (id, module, batch_id, step_code, title, operator, event_at, user_id) VALUES ('rl-op', 'tissue_culture', 'RL-B1', 'rl_init', 'RL Init', 'admin', datetime('now', '-30 days'), ?)",
    [adminId],
  );
  run("INSERT INTO quarantine_record (id, request_id, batch_no, start_date, end_date, status) VALUES ('rl-q', 'rl-req', 'RL-Q1', date('now'), date('now', '+1 day'), 'quarantining')");
  run("INSERT INTO intro_request (id, req_no, applicant_org, qualification_expiry, status, created_by) VALUES ('rl-intro', 'RL-INT-1', 'RL Org', date('now', '+1 day'), 'pending', 'admin')");
  run("INSERT INTO dist_request (id, req_no, applicant, applicant_org, status, duration_days, created_by) VALUES ('rl-dist', 'RL-D-1', 'RL Applicant', 'RL Org', 'approved', 1, 'admin')");

  const count = () => get('SELECT COUNT(*) AS c FROM sys_message').c;
  const base = count();

  // 预修复时这四个 GET 会各自 pushMessage → 计数增加，测试红灯
  const gets = [
    '/api/intro/quarantine/reminders',
    '/api/intro/qualification/reminders',
    '/api/operations/overdue',
    '/api/dist/reminders',
  ];
  for (const url of gets) {
    const res = await app.inject({ method: 'GET', url, headers: auth() });
    assert.equal(res.statusCode, 200, `${url} 应 200，实际 ${res.statusCode}: ${res.body}`);
  }
  assert.equal(count(), base, 'GET 请求不得写入 sys_message');

  // 扫描器负责生成提醒
  const { checkIntroReminders } = await import('../src/routes/intro.js');
  const { scanOperationOverdue } = await import('../src/routes/operations.js');
  const { checkDistReminders } = await import('../src/routes/dist.js');
  assert.equal(typeof checkIntroReminders, 'function', 'intro.js 应导出 checkIntroReminders');
  assert.equal(typeof scanOperationOverdue, 'function', 'operations.js 应导出 scanOperationOverdue');
  assert.equal(typeof checkDistReminders, 'function', 'dist.js 应导出 checkDistReminders');

  checkIntroReminders();
  scanOperationOverdue();
  checkDistReminders();
  const afterScan = count();
  assert.ok(afterScan > base, `扫描器应生成提醒消息（base=${base}, after=${afterScan}）`);

  // 同日同对象同类型去重：重复扫描不得再增
  checkIntroReminders();
  scanOperationOverdue();
  checkDistReminders();
  assert.equal(count(), afterScan, '扫描器重复执行应被同日去重');
});

// ---- R9：CAST 前排除空值/非数字 ----
test('R9 数值筛选不得把 NULL / 空串 / 非数字当成 0', async () => {
  run("INSERT INTO trait_def (id, code, name_en, name_zh, category, value_type, is_system, sort_order) VALUES ('rl-trait', 'rl_yield', 'RL Yield', 'RL 产量', 'other', 'number', 0, 0)");
  const rows = [
    ['rl-a1', 'RL-1', '{"rl_yield":""}'],
    ['rl-a2', 'RL-2', '{"rl_yield":"abc"}'],
    ['rl-a3', 'RL-3', '{"rl_yield":"12"}'],
    ['rl-a4', 'RL-4', '{"rl_yield":5}'],
    ['rl-a5', 'RL-5', '{}'],
  ];
  for (const [id, pid, json] of rows) {
    run('INSERT INTO accession (id, primary_id, display_name, data_json) VALUES (?,?,?,?)', [id, pid, pid, json]);
  }

  // 预修复时 CAST('' AS REAL)=0、CAST('abc' AS REAL)=0 均 < 10 → 误命中 rl-a1/rl-a2
  const res = await app.inject({
    method: 'POST',
    url: '/api/accessions/query',
    headers: auth(),
    payload: { conditions: [{ traitCode: 'rl_yield', op: 'lt', value: '10' }] },
  });
  assert.equal(res.statusCode, 200, res.body);
  const ids = res.json().accessions.map(a => a.id).sort();
  assert.deepEqual(ids, ['rl-a4'], `仅数值 5 应命中 lt 10，实际 ${JSON.stringify(ids)}`);

  const b = await app.inject({
    method: 'POST',
    url: '/api/accessions/bitable-query',
    headers: auth(),
    payload: { filters: [{ field: 'rl_yield', op: 'lt', value: '10' }], limit: 100 },
  });
  assert.equal(b.statusCode, 200, b.body);
  const bIds = b.json().rows.map(r => r.id).sort();
  assert.deepEqual(bIds, ['rl-a4'], `多维表格筛选同样只应命中数值 5，实际 ${JSON.stringify(bIds)}`);
});
