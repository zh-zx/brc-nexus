// v2.19 包 C：RBAC 收口回归测试（声明式 routePolicy + 5 角色越权矩阵）。
// 三条主线：
//   C-1 全路由权限登记：Fastify 已注册路由 ↔ routePolicy.js 白名单双向一致（漏登记/过期登记 → 红灯）；
//   C-2 登记表自检：身份合法、写路由不给 external/regulator（除非显式标记）；
//   C-3 5 角色越权矩阵穷举：每条 roles 路由 —— 未登录 401；allow 不含的身份一律 403（策略层拦截，不执行 handler，无副作用）；
//   C-4 代表性业务端点正反用例（含 operator 写种质 200、external 读业务面 403、intro 明细归属）。
// 运行：cd server && node --test test/route-policy.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

// ---- 环境必须在任何引用 connection.js 的模块 import 之前设置 ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-rbac-'));
process.env.BRC_DB_PATH = path.join(tmpDir, 'brc.db');
process.env.BRC_LOG_LEVEL = 'silent';
process.env.BRC_PORT = '0';

const { initDb, run, get, closeDb } = await import('../src/db/connection.js');
const { runMigrations } = await import('../src/db/schema.js');
const { clearSettingsCache } = await import('../src/db/settings.js');
const { signToken } = await import('../src/middleware/auth.js');
const { ROUTE_POLICIES, IDENTITIES } = await import('../src/middleware/routePolicy.js');
const { buildApp } = await import('../src/index.js');

const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const NON_API_REGISTERED = new Set(['/*', '/uploads/*', '/ws/print-agent', '/mcp']);

let app;
const tokens = {};
const users = {};

const concreteUrl = (p) => p.replace(/:[A-Za-z0-9_]+/g, 'x');
const bearer = (id) => ({ authorization: `Bearer ${tokens[id]}` });

before(async () => {
  initDb();
  runMigrations();
  clearSettingsCache();
  const mk = (username, role, userType) => {
    const id = `u-${username}`;
    run(
      "INSERT INTO user (id, username, password_hash, role, display_name, user_type, status) VALUES (?,?,?,?,?,?,'active')",
      [id, username, 'x', role, username, userType],
    );
    const u = { id, username, role, user_type: userType };
    tokens[userType === 'operator' && role === 'admin' ? 'admin' : userType] = signToken(u);
    return u;
  };
  users.admin = mk('rbac-admin', 'admin', 'operator');
  users.operator = mk('rbac-operator', 'user', 'operator');
  users.approver = mk('rbac-approver', 'user', 'approver');
  users.regulator = mk('rbac-regulator', 'user', 'regulator');
  users.external = mk('rbac-external', 'user', 'external');
  app = await buildApp({});
  await app.ready(); // 触发插件注册完成，routeRegistry 才收集齐全
});

after(() => {
  try { if (app) app.close(); } catch { /* ignore */ }
  try { closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------- C-1 全路由权限登记（机器硬门禁第 1 条） ----------

test('C-1 已注册路由与 routePolicy 白名单双向一致', () => {
  assert.ok(Array.isArray(app.routeRegistry), 'buildApp 应通过 onRoute 暴露 routeRegistry');
  const registered = app.routeRegistry
    .filter((r) => r.method !== 'HEAD' && r.method !== 'OPTIONS')
    .filter((r) => r.url.startsWith('/api/') || NON_API_REGISTERED.has(r.url) || r.url.startsWith('/uploads/'));
  const apiCount = registered.filter((r) => r.url.startsWith('/api/')).length;
  assert.ok(apiCount >= 150, `API 路由数量异常（${apiCount}），routeRegistry 收集可能失效`);

  const regSet = new Set(registered.map((r) => `${r.method} ${r.url}`));
  const polSet = new Set(ROUTE_POLICIES.map((p) => `${p.method} ${p.path}`));

  const missing = [...regSet].filter((k) => !polSet.has(k));
  assert.deepEqual(missing, [], `以下已注册路由未在 server/src/middleware/routePolicy.js 登记权限策略：\n${missing.join('\n')}`);

  const stale = ROUTE_POLICIES
    .filter((p) => !regSet.has(`${p.method} ${p.path}`) && !p.optional)
    .map((p) => `${p.method} ${p.path}`);
  assert.deepEqual(stale, [], `以下登记项在 Fastify 中不存在（过期或拼写错误）：\n${stale.join('\n')}`);
});

// ---------- C-2 登记表自检 ----------

test('C-2 登记表自检：身份合法、写路由不得放行 external/regulator（除非显式标记）', () => {
  const seen = new Set();
  for (const p of ROUTE_POLICIES) {
    const key = `${p.method} ${p.path}`;
    assert.ok(!seen.has(key), `重复登记：${key}`);
    seen.add(key);
    assert.ok(['public', 'token', 'roles'].includes(p.kind), `${key} 的 kind 非法`);
    assert.ok(p.note, `${key} 缺少 note（说明放行依据）`);
    if (p.kind !== 'roles') continue;
    assert.ok(Array.isArray(p.allow) && p.allow.length > 0, `${key} allow 不得为空`);
    for (const id of p.allow) {
      assert.ok(IDENTITIES.includes(id), `${key} 含未知身份 ${id}`);
    }
    assert.ok(p.allow.includes('admin'), `${key} 未包含 admin——本系统 admin 为超管，不得被策略拒绝`);
    if (WRITE_METHODS.has(p.method)) {
      if (p.allow.includes('external')) {
        assert.equal(p.externalOk, true, `${key} 为写方法却放行 external，必须标记 externalOk 并说明理由`);
      }
      if (p.allow.includes('regulator')) {
        assert.equal(p.readOnlyOk, true, `${key} 为写方法却放行 regulator，必须标记 readOnlyOk（仅限读语义 POST/会话动作）`);
      }
    }
  }
});

// ---------- C-3 5 角色越权矩阵（策略层穷举，无副作用） ----------

test('C-3 每条 roles 路由：未登录 401；allow 之外的身份一律 403', async () => {
  const failures = [];
  const probe = async (pol, id) => {
    const res = await app.inject({
      method: pol.method,
      url: concreteUrl(pol.path),
      ...(id ? { headers: bearer(id) } : {}),
    });
    return res.statusCode;
  };
  for (const pol of ROUTE_POLICIES) {
    if (pol.kind !== 'roles') continue;
    const anon = await probe(pol, null);
    if (anon !== 401) failures.push(`未登录 ${pol.method} ${pol.path} → ${anon}（应 401）`);
    for (const id of ['operator', 'approver', 'regulator', 'external']) {
      if (pol.allow.includes(id)) continue;
      const code = await probe(pol, id);
      if (code !== 403) failures.push(`${id} ${pol.method} ${pol.path} → ${code}（应 403）`);
    }
  }
  assert.deepEqual(failures, [], `越权矩阵失败：\n${failures.join('\n')}`);
});

test('C-3b 公开路由不要求登录，token 路由由各自鉴权', async () => {
  for (const pol of ROUTE_POLICIES.filter((p) => p.kind === 'public' && !p.optional)) {
    const res = await app.inject({ method: pol.method, url: concreteUrl(pol.path) });
    assert.ok(![401, 403].includes(res.statusCode), `公开路由 ${pol.method} ${pol.path} 被权限层拦截（${res.statusCode}）`);
  }
});

// ---------- C-4 代表性业务端点正反用例 ----------

test('C-4a 种质写收口：operator/admin 可写，approver/regulator/external 拒绝', async () => {
  const payload = { primaryId: 'RBAC-ACC-1', displayName: 'RBAC 测试种质', species: 'potato' };
  const post = async (id) => app.inject({
    method: 'POST', url: '/api/accessions', payload,
    headers: { 'content-type': 'application/json', ...bearer(id) },
  });
  assert.equal((await post('operator')).statusCode, 200, 'operator 应可建种质');
  assert.equal((await post('approver')).statusCode, 403, 'approver 不应有录入种质权限');
  assert.equal((await post('regulator')).statusCode, 403, 'regulator 只读');
  assert.equal((await post('external')).statusCode, 403, 'external 不应接入种质录入');

  const created = get("SELECT id FROM accession WHERE primary_id = 'RBAC-ACC-1'");
  assert.ok(created, 'operator 建种质应落库');
  const put = await app.inject({
    method: 'PUT', url: `/api/accessions/${created.id}`,
    payload: { primaryId: 'RBAC-ACC-1', displayName: '改后名称' },
    headers: { 'content-type': 'application/json', ...bearer('operator') },
  });
  assert.equal(put.statusCode, 200, 'operator 应可改种质');
  const putByExt = await app.inject({
    method: 'PUT', url: `/api/accessions/${created.id}`,
    payload: { primaryId: 'RBAC-ACC-1', displayName: 'x' },
    headers: { 'content-type': 'application/json', ...bearer('external') },
  });
  assert.equal(putByExt.statusCode, 403, 'external 不应可改种质');
});

test('C-4b 房间/性状/标签模板等配置写收口为 admin', async () => {
  const as = (id) => ({ 'content-type': 'application/json', ...bearer(id) });
  const roomByOp = await app.inject({
    method: 'POST', url: '/api/rooms', payload: { name: 'RBAC Room' }, headers: as('operator'),
  });
  assert.equal(roomByOp.statusCode, 403, 'rooms 写应收口为 admin');
  const roomByAdmin = await app.inject({
    method: 'POST', url: '/api/rooms', payload: { name: 'RBAC Room' }, headers: as('admin'),
  });
  assert.equal(roomByAdmin.statusCode, 200, 'admin 应可建房间');
  const roomId = roomByAdmin.json().id;
  const roomPutByOp = await app.inject({
    method: 'PUT', url: `/api/rooms/${roomId}`, payload: { name: 'RBAC Room 2' }, headers: as('operator'),
  });
  assert.equal(roomPutByOp.statusCode, 403, 'rooms PUT 应收口为 admin');

  const traitByOp = await app.inject({
    method: 'POST', url: '/api/traits', payload: { code: 'rbac_trait', nameZh: 'RBAC性状' }, headers: as('operator'),
  });
  assert.equal(traitByOp.statusCode, 403, '性状字典写应收口为 admin');
  const tplByOp = await app.inject({
    method: 'POST', url: '/api/templates', payload: { name: 'RBAC模板' }, headers: as('operator'),
  });
  assert.equal(tplByOp.statusCode, 403, '标签模板写应收口为 admin');
});

test('C-4c 打印：operator 可提交，external/regulator 拒绝', async () => {
  const payload = { items: [{ primaryId: 'RBAC-ACC-1' }], templateId: '', printerName: '', labelsHtml: '<div>x</div>' };
  const as = (id) => ({ 'content-type': 'application/json', ...bearer(id) });
  assert.equal((await app.inject({ method: 'POST', url: '/api/print', payload, headers: as('operator') })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/print', payload, headers: as('external') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/print', payload, headers: as('regulator') })).statusCode, 403);
});

test('C-4d 读面：external 不得读业务数据，regulator 可读；personal 面 external 可用', async () => {
  const get = (url, id) => app.inject({ method: 'GET', url, headers: bearer(id) });
  assert.equal((await get('/api/accessions', 'external')).statusCode, 403, 'external 不应读种质');
  assert.equal((await get('/api/accessions', 'regulator')).statusCode, 200, 'regulator 应可读种质');
  assert.equal((await get('/api/dashboard/stats', 'external')).statusCode, 403, 'external 不应读仪表盘');
  assert.equal((await get('/api/dashboard/stats', 'regulator')).statusCode, 200, 'regulator 应可读仪表盘');
  assert.equal((await get('/api/my/settings', 'external')).statusCode, 200, 'external 应可读个人设置');
  assert.equal((await get('/api/messages', 'external')).statusCode, 200, 'external 应可读自己的消息');
  assert.equal((await get('/api/auth/me', 'external')).statusCode, 200, 'external 应可读个人资料');
  assert.equal((await get('/api/users', 'operator')).statusCode, 403, '用户管理应仅 admin');
});

test('C-4e intro 申请明细归属：admin/approver/regulator 全读，operator/external 仅本人', async () => {
  run("INSERT INTO intro_request (id, req_no, applicant_org, resource_type, created_by) VALUES ('rbac-in-mine', 'IN-RBAC-1', 'Org', 'seed', 'rbac-external')");
  run("INSERT INTO intro_request (id, req_no, applicant_org, resource_type, created_by) VALUES ('rbac-in-other', 'IN-RBAC-2', 'Org', 'seed', 'someone-else')");
  const get = (id, who) => app.inject({ method: 'GET', url: `/api/intro/requests/${id}`, headers: bearer(who) });
  assert.equal((await get('rbac-in-mine', 'external')).statusCode, 200, 'external 应可读自己创建的申请');
  assert.equal((await get('rbac-in-other', 'external')).statusCode, 403, 'external 不应读他人申请');
  assert.equal((await get('rbac-in-other', 'operator')).statusCode, 403, 'operator 不应读他人申请');
  assert.equal((await get('rbac-in-other', 'approver')).statusCode, 200, 'approver 需读全部申请以审批');
  assert.equal((await get('rbac-in-other', 'regulator')).statusCode, 200, 'regulator 应可读全部申请');
  assert.equal((await get('rbac-in-other', 'admin')).statusCode, 200, 'admin 应可读全部申请');
});

test('C-4f 停用账号即使 policyGuard 先鉴权也必须被拒（authMiddleware 短路不削弱回查）', async () => {
  run("INSERT INTO user (id, username, password_hash, role, display_name, user_type, status) VALUES ('u-rbac-off', 'rbac-off', 'x', 'user', 'off', 'operator', 'disabled')");
  const offToken = signToken({ id: 'u-rbac-off', username: 'rbac-off', role: 'user', user_type: 'operator' });
  const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${offToken}` } });
  assert.equal(res.statusCode, 401, '停用账号应 401');
});
