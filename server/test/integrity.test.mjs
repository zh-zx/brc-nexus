// v2.19 数据完整性包 B 集成测试：node:test + fastify.inject，临时 DB。
// 覆盖：房间库存替换的原子性（中途失败回滚）；改名级联补齐（ai_token/upload_file/accession）
//   且与用户行同事务；建行/改号按 primary_id 判重 409 + 唯一索引；inventory/omics/dist 索引齐全；
//   历史库已有重复 primary_id 时迁移不崩溃、不建唯一索引并告警；
//   B-7：改名级联覆盖剩余全部 username 列（B 包补记），审计两表保持旧名。
//
// 运行：cd server && node --test test/integrity.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- 环境必须在任何引用 connection.js 的模块 import 之前设置 ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-b-'));
process.env.BRC_DB_PATH = path.join(tmpDir, 'brc.db');
process.env.BRC_LOG_LEVEL = 'silent';
process.env.BRC_PORT = '0';

const { initDb, run, get, all, closeDb } = await import('../src/db/connection.js');
const { runMigrations } = await import('../src/db/schema.js');
const { signToken } = await import('../src/middleware/auth.js');
const { buildApp } = await import('../src/index.js');

let app;
let adminToken;

const jsonHeaders = (t) => ({ 'content-type': 'application/json', authorization: `Bearer ${t}` });
const adminHeaders = () => jsonHeaders(adminToken);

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

async function createUser(username) {
  const res = await app.inject({
    method: 'POST', url: '/api/users', headers: adminHeaders(),
    payload: { username, password: 'test123456', role: 'user' },
  });
  assert.equal(res.statusCode, 200, `建用户失败: ${res.body}`);
  const id = res.json().id;
  return { id, token: signToken({ id, username, role: 'user', user_type: 'operator' }) };
}

// ---------- B-1 房间库存替换原子性 ----------

test('B-1 库存替换是原子操作：中途失败时旧库存保留、房间名回滚', async () => {
  const created = await app.inject({
    method: 'POST', url: '/api/rooms', headers: adminHeaders(), payload: { name: 'B1-Room' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const roomId = created.json().id;

  let res = await app.inject({
    method: 'PUT', url: `/api/rooms/${roomId}`, headers: adminHeaders(),
    payload: { name: 'B1-Room', items: [{ germplasmName: 'B1-A', quantity: 5, form: 'Glass Tube' }] },
  });
  assert.equal(res.statusCode, 200, res.body);

  // 第二个物品 quantity 为对象：无法绑定 SQLite 参数，插入中途抛错 → 整个替换应回滚
  res = await app.inject({
    method: 'PUT', url: `/api/rooms/${roomId}`, headers: adminHeaders(),
    payload: {
      name: 'B1-Room-RENAMED',
      items: [
        { germplasmName: 'B1-B', quantity: 3, form: 'Glass Tube' },
        { germplasmName: 'B1-BAD', quantity: { x: 1 }, form: 'Glass Tube' },
      ],
    },
  });
  assert.equal(res.statusCode, 500, `预期中途失败返回 500，实际 ${res.statusCode}: ${res.body}`);

  const room = get('SELECT name FROM room WHERE id = ?', [roomId]);
  assert.equal(room.name, 'B1-Room', '房间改名应随事务一并回滚');
  const items = all('SELECT germplasm_name, quantity FROM inventory WHERE room_id = ? ORDER BY germplasm_name', [roomId]);
  assert.equal(items.length, 1, '旧库存应原样保留（不能被清空）');
  assert.equal(items[0].germplasm_name, 'B1-A');
  assert.equal(items[0].quantity, 5);
});

// ---------- B-2 房间库存聚合（去 N+1 的行为回归） ----------

test('B-2 GET /api/rooms 聚合返回每个房间的库存明细', async () => {
  const r1 = (await app.inject({ method: 'POST', url: '/api/rooms', headers: adminHeaders(), payload: { name: 'B2-R1' } })).json();
  const r2 = (await app.inject({ method: 'POST', url: '/api/rooms', headers: adminHeaders(), payload: { name: 'B2-R2' } })).json();
  for (const [room, names] of [[r1, ['R1-X', 'R1-Y']], [r2, ['R2-Z']]]) {
    const res = await app.inject({
      method: 'PUT', url: `/api/rooms/${room.id}`, headers: adminHeaders(),
      payload: { name: room.name, items: names.map(n => ({ germplasmName: n, quantity: 1, form: 'Glass Tube' })) },
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  const list = (await app.inject({ method: 'GET', url: '/api/rooms', headers: adminHeaders() })).json().rooms;
  const byName = new Map(list.map(r => [r.name, r]));
  assert.deepEqual(byName.get('B2-R1').items.map(i => i.germplasmName).sort(), ['R1-X', 'R1-Y']);
  assert.deepEqual(byName.get('B2-R2').items.map(i => i.germplasmName), ['R2-Z']);
  assert.equal(byName.get('B2-R1').items[0].roomId, r1.id, '库存项应带 roomId');
});

// ---------- B-3 改名级联 ----------

test('B-3 改名级联补齐 ai_token.created_by / upload_file.uploaded_by / accession.last_modified_by', async () => {
  const u = await createUser('ren1');
  run('INSERT INTO ai_token (id, token_hash, name, role, enabled, created_by) VALUES (?,?,?,?,1,?)',
    ['tok-b3', 'hash-b3', 'B3 令牌', 'external', 'ren1']);
  run('INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by) VALUES (?,?,?,?,?,?)',
    ['up-b3', 'a.png', 'a.png', 'image/png', 1, 'ren1']);
  run('INSERT INTO accession (id, data_json, primary_id, display_name, last_modified_by) VALUES (?,?,?,?,?)',
    ['acc-b3', '{}', 'T-B3-REN', 'Ren', 'ren1']);
  run('INSERT INTO operation_record (id, module, operator) VALUES (?,?,?)',
    ['op-b3', 'tissue_culture', 'ren1']);

  const res = await app.inject({
    method: 'PUT', url: '/api/my/profile', headers: jsonHeaders(u.token),
    payload: { username: 'ren2' },
  });
  assert.equal(res.statusCode, 200, `改名失败: ${res.body}`);

  assert.equal(get("SELECT created_by FROM ai_token WHERE id = 'tok-b3'").created_by, 'ren2', 'ai_token.created_by 未级联');
  assert.equal(get("SELECT uploaded_by FROM upload_file WHERE id = 'up-b3'").uploaded_by, 'ren2', 'upload_file.uploaded_by 未级联');
  assert.equal(get("SELECT last_modified_by FROM accession WHERE id = 'acc-b3'").last_modified_by, 'ren2', 'accession.last_modified_by 未级联');
  // 既有级联不得回归
  assert.equal(get("SELECT operator FROM operation_record WHERE id = 'op-b3'").operator, 'ren2');
  // 审计留旧名（审计不可篡改原则）
  const aud = get("SELECT username FROM audit_log WHERE action = 'PROFILE_UPDATE' AND record_id = ? ORDER BY id DESC LIMIT 1", [u.id]);
  assert.equal(aud.username, 'ren1');
});

// ---------- B-4 primary_id 判重 + 唯一索引 ----------

test('B-4 建行/改号按 primary_id 判重返回 409，唯一索引存在', async () => {
  let res = await app.inject({
    method: 'POST', url: '/api/accessions', headers: adminHeaders(),
    payload: { primaryId: 'T-B4-A', displayName: 'A' },
  });
  assert.equal(res.statusCode, 200, res.body);

  res = await app.inject({
    method: 'POST', url: '/api/accessions', headers: adminHeaders(),
    payload: { primaryId: 'T-B4-A', displayName: 'A-dup' },
  });
  assert.equal(res.statusCode, 409, `重复建行应返回 409，实际 ${res.statusCode}: ${res.body}`);

  const created = await app.inject({
    method: 'POST', url: '/api/accessions', headers: adminHeaders(),
    payload: { primaryId: 'T-B4-B', displayName: 'B' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const idB = created.json().id;

  res = await app.inject({
    method: 'PUT', url: `/api/accessions/${idB}`, headers: adminHeaders(),
    payload: { primaryId: 'T-B4-A', displayName: 'B-renamed' },
  });
  assert.equal(res.statusCode, 409, `改号撞已有编号应返回 409，实际 ${res.statusCode}: ${res.body}`);

  const cnt = get("SELECT COUNT(*) AS c FROM accession WHERE primary_id = 'T-B4-A'");
  assert.equal(cnt.c, 1);
  assert.equal(get("SELECT display_name FROM accession WHERE id = ?", [idB]).display_name, 'B', '撞号的 PUT 不得落库');

  const idx = get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_accession_primary_id_unique'");
  assert.ok(idx, '缺少 primary_id 唯一索引');
});

// ---------- B-5 高频子表索引 ----------

test('B-5 inventory / accession_omics / dist 子表索引齐全', () => {
  const names = [
    'idx_inventory_room', 'idx_inventory_accession',
    'idx_omics_accession',
    'idx_dist_approval_request', 'idx_dist_order_request', 'idx_dist_tracking_request',
  ];
  for (const name of names) {
    assert.ok(get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [name]), `缺索引 ${name}`);
  }
});

// ---------- B-6 历史库含重复编号时迁移的防御 ----------

test('B-6 历史库已有重复 primary_id：迁移不崩溃、跳过唯一索引并告警', () => {
  const dupDb = path.join(tmpDir, 'dup.db');
  const connUrl = pathToFileURL(path.join(__dirname, '../src/db/connection.js')).href;
  const schemaUrl = pathToFileURL(path.join(__dirname, '../src/db/schema.js')).href;
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const raw = new DatabaseSync(process.env.BRC_DB_PATH);
    raw.exec("CREATE TABLE accession (id TEXT PRIMARY KEY, data_json TEXT NOT NULL, primary_id TEXT, display_name TEXT, species TEXT, origin TEXT, source_upload_id TEXT, last_modified_by TEXT, last_modified_at TEXT, created_at TEXT)");
    raw.prepare("INSERT INTO accession (id, data_json, primary_id) VALUES (?, '{}', ?)").run('a', 'DUP-X');
    raw.prepare("INSERT INTO accession (id, data_json, primary_id) VALUES (?, '{}', ?)").run('b', 'DUP-X');
    raw.close();
    const conn = await import('${connUrl}');
    conn.initDb();
    const { runMigrations } = await import('${schemaUrl}');
    runMigrations();
    const idx = conn.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_accession_primary_id_unique'");
    console.log('RESULT ' + JSON.stringify({ uniq: idx ? idx.name : null }));
    conn.closeDb();
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, BRC_DB_PATH: dupDb },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(r.status, 0, `子进程迁移失败:\n${r.stderr}`);
  const out = `${r.stdout}\n${r.stderr}`;
  const m = out.match(/RESULT (\{.*\})/);
  assert.ok(m, `未拿到子进程结果:\n${out}`);
  assert.equal(JSON.parse(m[1]).uniq, null, '存在重复编号时不应创建唯一索引');
  assert.match(out, /重复 primary_id/, '应输出跳过唯一索引的告警');
});

// ---------- B-7 改名级联补齐（二）：剩余 username 列全覆盖 ----------

test('B-7 改名级联覆盖剩余全部 username 列；审计两表保持旧名', async () => {
  const u = await createUser('ren5');
  const old = 'ren5';

  run('INSERT INTO excel_upload (id, filename, row_count, import_mode, raw_columns_json, raw_rows_json, mapping_json, uploaded_by) VALUES (?,?,?,?,?,?,?,?)',
    ['xl-b7', 'f.xlsx', 0, 'replace', '[]', '[]', '{}', old]);
  run('INSERT INTO intro_request (id, req_no, applicant_org, resource_type, created_by) VALUES (?,?,?,?,?)',
    ['in-b7', 'IN-B7-1', 'Org', 'seed', old]);
  run('INSERT INTO intro_approval (id, request_id, stage, approver) VALUES (?,?,?,?)', ['ia-b7', 'in-b7', 1, old]);
  run('INSERT INTO dist_request (id, req_no, created_by) VALUES (?,?,?)', ['ds-b7', 'DS-B7-1', old]);
  run('INSERT INTO dist_approval (id, request_id, stage, approver) VALUES (?,?,?,?)', ['da-b7', 'ds-b7', 1, old]);
  run('INSERT INTO accession_omics (id, accession_id, category, title, created_by) VALUES (?,?,?,?,?)',
    ['om-b7', 'acc-b7', 'snp', 'T', old]);
  run('INSERT INTO cryo_record (id, device_id, event_type, operator) VALUES (?,?,?,?)', ['cr-b7', 'dev-b7', 'in', old]);
  run('INSERT INTO cryo_alarm (id, device_id, alarm_type, resolved_by) VALUES (?,?,?,?)', ['ca-b7', 'dev-b7', 'temp', old]);
  run('INSERT INTO work_order (id, wo_no, title, created_by) VALUES (?,?,?,?)', ['wo-b7', 'WO-B7-1', 'T', old]);
  run('INSERT INTO work_order_assignee (id, work_order_id, user_id, assigned_by) VALUES (?,?,?,?)',
    ['wa-b7', 'wo-b7', 'u-b7', old]);
  run('INSERT INTO inspection_task (id, title, target_type, created_by) VALUES (?,?,?,?)', ['it-b7', 'T', 'inventory', old]);
  run('INSERT INTO inspection_record (id, task_id, username) VALUES (?,?,?)', ['ir-b7', 'it-b7', old]);
  run('INSERT INTO operation_record_review (id, record_id, reviewer) VALUES (?,?,?)', ['rv-b7', 'op-b7', old]);
  run('INSERT INTO record_time_correction (id, ref_table, ref_id, corrected_by) VALUES (?,?,?,?)',
    ['tc-b7', 'operation_record', 'op-b7', old]);
  run('INSERT INTO login_lock (id, username, locked_until, reason) VALUES (?,?,?,?)',
    ['lk-b7', old, '2099-01-01T00:00:00.000Z', 'B7']);
  run('INSERT INTO login_log (id, user_id, username, action) VALUES (?,?,?,?)', ['ll-b7', u.id, old, 'login']);

  const res = await app.inject({
    method: 'PUT', url: '/api/my/profile', headers: jsonHeaders(u.token),
    payload: { username: 'ren6' },
  });
  assert.equal(res.statusCode, 200, `改名失败: ${res.body}`);

  const cases = [
    ['excel_upload', 'uploaded_by', 'xl-b7'],
    ['intro_request', 'created_by', 'in-b7'],
    ['intro_approval', 'approver', 'ia-b7'],
    ['dist_request', 'created_by', 'ds-b7'],
    ['dist_approval', 'approver', 'da-b7'],
    ['accession_omics', 'created_by', 'om-b7'],
    ['cryo_record', 'operator', 'cr-b7'],
    ['cryo_alarm', 'resolved_by', 'ca-b7'],
    ['work_order', 'created_by', 'wo-b7'],
    ['work_order_assignee', 'assigned_by', 'wa-b7'],
    ['inspection_task', 'created_by', 'it-b7'],
    ['inspection_record', 'username', 'ir-b7'],
    ['operation_record_review', 'reviewer', 'rv-b7'],
    ['record_time_correction', 'corrected_by', 'tc-b7'],
    ['login_lock', 'username', 'lk-b7'],
  ];
  for (const [table, col, id] of cases) {
    assert.equal(get(`SELECT ${col} AS v FROM ${table} WHERE id = ?`, [id]).v, 'ren6', `${table}.${col} 未级联`);
  }
  // 审计两表有意不级联（审计留旧名，不可篡改）
  assert.equal(get("SELECT username FROM login_log WHERE id = 'll-b7'").username, 'ren5', 'login_log 不应级联');
  const aud = get("SELECT username FROM audit_log WHERE action = 'PROFILE_UPDATE' AND record_id = ? ORDER BY id DESC LIMIT 1", [u.id]);
  assert.equal(aud.username, 'ren5', 'audit_log 不应级联');
});
