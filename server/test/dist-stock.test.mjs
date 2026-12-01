// SPEC-001 分发任务单联动扣减库存——验收测试。
// 覆盖：五条验收（状态机 400 / 库存不足 409 整单回滚 / 正常出库扣减+审计 /
//   6 身份权限矩阵 / 冻存部分出库不删行）+ 撤销接口 + items 数据契约 + 已扣库申请禁止物理删除。
//
// 运行：cd server && node --test test/dist-stock.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- 环境必须在任何引用 connection.js 的模块 import 之前设置（临时库，绝不碰生产库） ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-ds-'));
process.env.BRC_DB_PATH = path.join(tmpDir, 'brc.db');
process.env.BRC_LOG_LEVEL = 'silent';
process.env.BRC_PORT = '0';

const { initDb, run, get, closeDb } = await import('../src/db/connection.js');
const { runMigrations } = await import('../src/db/schema.js');
const { buildApp } = await import('../src/index.js');

let app;
let adminToken;
const tokens = {};

const jsonHeaders = (t) => ({ 'content-type': 'application/json', authorization: `Bearer ${t}` });
// 无 body 的 POST 不能带 Content-Type（CLAUDE.md 踩坑点 27，否则 Fastify 400）
const authHeaders = (t) => ({ authorization: `Bearer ${t}` });

before(async () => {
  initDb();
  runMigrations();
  app = await buildApp({});
  const res = await app.inject({
    method: 'POST', url: '/api/auth/setup',
    payload: { username: 'admin', password: 'admin123', displayName: 'Admin' },
  });
  assert.equal(res.statusCode, 200, `管理员初始化失败: ${res.body}`);
  adminToken = res.json().token;
  for (const [name, type] of [['ext1', 'external'], ['reg1', 'regulator'], ['op1', 'operator'], ['appr1', 'approver']]) {
    const created = await app.inject({
      method: 'POST', url: '/api/users', headers: jsonHeaders(adminToken),
      payload: { username: name, password: 'test123456', role: 'user', userType: type },
    });
    assert.equal(created.statusCode, 200, `建用户 ${name} 失败: ${created.body}`);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'test123456' } });
    assert.equal(login.statusCode, 200, `登录 ${name} 失败: ${login.body}`);
    tokens[name] = login.json().token;
  }
  run("INSERT INTO room (id, name) VALUES ('room-ds', 'DS Room')");
});

after(() => {
  try { if (app) app.close(); } catch { /* ignore */ }
  try { closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function createRequest(token, applicant = 'Org') {
  const res = await app.inject({
    method: 'POST', url: '/api/dist/requests', headers: jsonHeaders(token),
    payload: { applicant, resourceType: 'potato', qty: 5 },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().id;
}

function approveRequest(id) {
  run("UPDATE dist_request SET status = 'approved' WHERE id = ?", [id]);
}

function seedInventory(id, qty) {
  run('INSERT INTO inventory (id, room_id, germplasm_name, quantity) VALUES (?,?,?,?)', [id, 'room-ds', `G-${id}`, qty]);
}

function stockOf(table, id) {
  return get(`SELECT quantity FROM ${table} WHERE id = ?`, [id])?.quantity;
}

function postOrder(token, payload) {
  return app.inject({
    method: 'POST', url: '/api/dist/orders',
    headers: token ? jsonHeaders(token) : {},
    payload,
  });
}

// ---------- 权限矩阵：POST /api/dist/orders（6 身份） ----------

test('SPEC-001 权限矩阵：POST /api/dist/orders 仅 admin 可用', async () => {
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  seedInventory('inv-perm', 5);
  const body = { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-perm', qty: 1 }] };

  assert.equal((await postOrder(null, body)).statusCode, 401, '未登录应 401');
  for (const who of ['ext1', 'reg1', 'op1', 'appr1']) {
    const res = await postOrder(tokens[who], body);
    assert.equal(res.statusCode, 403, `${who} 应 403，实际 ${res.statusCode}: ${res.body}`);
  }
  assert.equal(stockOf('inventory', 'inv-perm'), 5, '被拒请求不得扣库存');

  const ok = await postOrder(adminToken, body);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(stockOf('inventory', 'inv-perm'), 4, 'admin 建单应扣 1');
});

// ---------- 验收 1：pending / in_review / rejected → 400，库存不变 ----------

test('SPEC-001 验收1：未批准的申请不能生成任务单 → 400 且库存不变', async () => {
  seedInventory('inv-t1', 10);
  const pendingId = await createRequest(tokens.op1);
  let res = await postOrder(adminToken, { requestId: pendingId, items: [{ source: 'inventory', sourceId: 'inv-t1', qty: 3 }] });
  assert.equal(res.statusCode, 400, `pending 应 400，实际 ${res.statusCode}: ${res.body}`);
  assert.equal(stockOf('inventory', 'inv-t1'), 10);
  assert.equal(get('SELECT COUNT(*) AS c FROM dist_order WHERE request_id = ?', [pendingId]).c, 0);

  const reviewId = await createRequest(tokens.op1);
  run("UPDATE dist_request SET status = 'in_review' WHERE id = ?", [reviewId]);
  res = await postOrder(adminToken, { requestId: reviewId, items: [{ source: 'inventory', sourceId: 'inv-t1', qty: 3 }] });
  assert.equal(res.statusCode, 400, `in_review 应 400，实际 ${res.statusCode}: ${res.body}`);
  assert.equal(stockOf('inventory', 'inv-t1'), 10);

  const rejectedId = await createRequest(tokens.op1);
  run("UPDATE dist_request SET status = 'rejected' WHERE id = ?", [rejectedId]);
  res = await postOrder(adminToken, { requestId: rejectedId, items: [{ source: 'inventory', sourceId: 'inv-t1', qty: 3 }] });
  assert.equal(res.statusCode, 400, `rejected 应 400，实际 ${res.statusCode}: ${res.body}`);
  assert.equal(stockOf('inventory', 'inv-t1'), 10);
});

// ---------- 验收 2：库存不足 → 409，整单事务回滚 ----------

test('SPEC-001 验收2：任一明细库存不足 → 409，所有项均未扣减', async () => {
  seedInventory('inv-a', 10);
  seedInventory('inv-b', 1);
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  const res = await postOrder(adminToken, {
    requestId: reqId,
    items: [
      { source: 'inventory', sourceId: 'inv-a', qty: 3 },   // 足够，先扣
      { source: 'inventory', sourceId: 'inv-b', qty: 5 },   // 不足，整单拒绝
    ],
  });
  assert.equal(res.statusCode, 409, `应 409，实际 ${res.statusCode}: ${res.body}`);
  assert.equal(stockOf('inventory', 'inv-a'), 10, '已扣的 inv-a 必须随事务回滚');
  assert.equal(stockOf('inventory', 'inv-b'), 1);
  assert.equal(get('SELECT COUNT(*) AS c FROM dist_order WHERE request_id = ?', [reqId]).c, 0, '不得落任务单');

  // 不存在的来源同样按「可用库存 0」拒绝
  const miss = await postOrder(adminToken, { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-nope', qty: 1 }] });
  assert.equal(miss.statusCode, 409, miss.body);
});

// ---------- 验收 3：正常出库 ----------

test('SPEC-001 验收3：正常出库 → 库存减少、dist_order(stock_deducted=1)、audit_log 落库', async () => {
  seedInventory('inv-ok', 10);
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  const res = await postOrder(adminToken, {
    requestId: reqId, pickupMethod: 'self', logisticsNo: '', handler: 'E2E',
    items: [{ source: 'inventory', sourceId: 'inv-ok', qty: 3 }],
  });
  assert.equal(res.statusCode, 200, res.body);
  const orderId = res.json().id;
  assert.equal(stockOf('inventory', 'inv-ok'), 7);

  const order = get('SELECT * FROM dist_order WHERE id = ?', [orderId]);
  assert.equal(order.stock_deducted, 1);
  assert.deepEqual(JSON.parse(order.items_json), [{ source: 'inventory', sourceId: 'inv-ok', qty: 3 }]);

  const aud = get("SELECT * FROM audit_log WHERE table_name = 'dist_order' AND record_id = ? AND action = 'DIST_ORDER'", [orderId]);
  assert.ok(aud, '缺少 DIST_ORDER 审计记录');
  const afterJson = JSON.parse(aud.after_json);
  const snap = afterJson.items.find(x => x.sourceId === 'inv-ok');
  assert.equal(snap.beforeQty, 10, '审计应记录扣减前数量');
  assert.equal(snap.afterQty, 7, '审计应记录扣减后数量');
});

// ---------- 验收 4（跨身份 403 已在权限矩阵覆盖） ----------

// ---------- 验收 5：冻存部分出库 ----------

test('SPEC-001 验收5：冻存部分出库（5 取 2 剩 3），绝不整行删除', async () => {
  run("INSERT INTO freezer_sample (id, box_id, sample_code, quantity) VALUES ('fs-1', NULL, 'S-1', 5)");
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  const res = await postOrder(adminToken, { requestId: reqId, items: [{ source: 'freezer', sourceId: 'fs-1', qty: 2 }] });
  assert.equal(res.statusCode, 200, res.body);

  const row = get("SELECT * FROM freezer_sample WHERE id = 'fs-1'");
  assert.ok(row, '样品行不得被删除');
  assert.equal(row.quantity, 3, '剩余 3 管');

  const mv = get("SELECT * FROM freezer_movement WHERE sample_id = 'fs-1' ORDER BY rowid DESC LIMIT 1");
  assert.ok(mv, '应写 freezer_movement');
  assert.equal(mv.action, 'DIST_OUT');
  assert.equal(mv.operator, 'admin');
});

// ---------- 权限矩阵：GET /api/dist/requests/:id（6 身份） ----------

test('SPEC-001 权限矩阵：GET /api/dist/requests/:id 归属校验', async () => {
  const opReq = await createRequest(tokens.op1);
  const extReq = await createRequest(tokens.ext1);
  const getReq = (token, id) => app.inject({ method: 'GET', url: `/api/dist/requests/${id}`, headers: token ? jsonHeaders(token) : {} });

  assert.equal((await getReq(null, opReq)).statusCode, 401, '未登录应 401');
  assert.equal((await getReq(tokens.op1, opReq)).statusCode, 200, 'operator 本人可读');
  assert.equal((await getReq(tokens.op1, extReq)).statusCode, 403, 'operator 读他人应 403');
  assert.equal((await getReq(tokens.ext1, extReq)).statusCode, 200, 'external 本人可读');
  assert.equal((await getReq(tokens.ext1, opReq)).statusCode, 403, 'external 读他人应 403');

  for (const who of ['reg1', 'appr1', 'admin']) {
    const token = who === 'admin' ? adminToken : tokens[who];
    assert.equal((await getReq(token, opReq)).statusCode, 200, `${who} 应可读全部`);
    assert.equal((await getReq(token, extReq)).statusCode, 200, `${who} 应可读全部`);
  }
});

// ---------- 撤销接口 ----------

test('SPEC-001 撤销：数量加回、状态 reversed、重复撤销 409、历史未扣库单 400', async () => {
  seedInventory('inv-rev', 10);
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  const created = await postOrder(adminToken, { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-rev', qty: 3 }] });
  assert.equal(created.statusCode, 200, created.body);
  const orderId = created.json().id;
  assert.equal(stockOf('inventory', 'inv-rev'), 7);

  const denied = await app.inject({ method: 'POST', url: `/api/dist/orders/${orderId}/reverse`, headers: authHeaders(tokens.op1) });
  assert.equal(denied.statusCode, 403, '非 admin 不可撤销');

  const res = await app.inject({ method: 'POST', url: `/api/dist/orders/${orderId}/reverse`, headers: authHeaders(adminToken) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(stockOf('inventory', 'inv-rev'), 10, '撤销应加回数量');
  const order = get('SELECT * FROM dist_order WHERE id = ?', [orderId]);
  assert.equal(order.status, 'reversed');
  assert.equal(order.stock_deducted, 0);
  assert.ok(get("SELECT * FROM audit_log WHERE action = 'DIST_ORDER_REVERSE' AND record_id = ?", [orderId]), '撤销应有审计');

  const again = await app.inject({ method: 'POST', url: `/api/dist/orders/${orderId}/reverse`, headers: authHeaders(adminToken) });
  assert.equal(again.statusCode, 409, '重复撤销应 409');

  // 历史未扣库任务单不允许撤销回加（stock_deducted=0）
  run("INSERT INTO dist_order (id, request_id, items_json, status, stock_deducted) VALUES ('ord-legacy', ?, '[]', 'issued', 0)", [reqId]);
  const legacy = await app.inject({ method: 'POST', url: '/api/dist/orders/ord-legacy/reverse', headers: authHeaders(adminToken) });
  assert.equal(legacy.statusCode, 400, legacy.body);
});

// ---------- 数据契约：items 校验 ----------

test('SPEC-001 数据契约：items[] 每项必须 {source, sourceId, qty 正整数}', async () => {
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  seedInventory('inv-v', 5);
  const cases = [
    { requestId: reqId },
    { requestId: reqId, items: [] },
    { requestId: reqId, items: ['CIP-001 ×2'] },
    { requestId: reqId, items: [{ source: 'x', sourceId: 'inv-v', qty: 1 }] },
    { requestId: reqId, items: [{ source: 'inventory', sourceId: '', qty: 1 }] },
    { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-v', qty: 0 }] },
    { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-v', qty: 1.5 }] },
    { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-v', qty: '2' }] },
  ];
  for (const body of cases) {
    const res = await postOrder(adminToken, body);
    assert.equal(res.statusCode, 400, `${JSON.stringify(body)} 期望 400，实际 ${res.statusCode}: ${res.body}`);
  }
  assert.equal(stockOf('inventory', 'inv-v'), 5, '校验失败的请求不得扣库存');
});

// ---------- 已扣库任务单禁止随申请物理删除 ----------

test('SPEC-001 一致性：已扣库任务单不随申请物理删除，须先撤销', async () => {
  seedInventory('inv-del', 5);
  const reqId = await createRequest(tokens.op1);
  approveRequest(reqId);
  const created = await postOrder(adminToken, { requestId: reqId, items: [{ source: 'inventory', sourceId: 'inv-del', qty: 2 }] });
  assert.equal(created.statusCode, 200, created.body);
  const orderId = created.json().id;

  const del = await app.inject({ method: 'DELETE', url: `/api/dist/requests/${reqId}`, headers: jsonHeaders(adminToken) });
  assert.equal(del.statusCode, 409, `已扣库申请应拒绝删除，实际 ${del.statusCode}: ${del.body}`);
  assert.ok(get('SELECT id FROM dist_order WHERE id = ?', [orderId]), '任务单不得被物理删除');

  // 撤销后可删除
  const rev = await app.inject({ method: 'POST', url: `/api/dist/orders/${orderId}/reverse`, headers: authHeaders(adminToken) });
  assert.equal(rev.statusCode, 200, rev.body);
  const del2 = await app.inject({ method: 'DELETE', url: `/api/dist/requests/${reqId}`, headers: jsonHeaders(adminToken) });
  assert.equal(del2.statusCode, 200, del2.body);
  assert.equal(stockOf('inventory', 'inv-del'), 5, '撤销删除后库存应回到原值');
});
