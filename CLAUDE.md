# CLAUDE.md — BRC Nexus v2

## 硬红线（Hard Rules，违反任意一条视为任务失败，禁止提交）

> 2026-12-01 用户下发的强约束，原文落录于此处（最顶部）。**先遵守，再动手。**
> 现状差距（如实记录，修复已归入整改包）：红线 1 **已清零**（2026-12-01 包 C：`server/src/middleware/routePolicy.js` 已创建并接管全部 `/api/` 路由，`server/test/route-policy.test.mjs` 做全路由双向比对）；红线 3 **已清零**（2026-12-01 包 D：print-agent 两个 BrowserWindow 均为 `nodeIntegration:false / contextIsolation:true / sandbox:true`，打印窗口另加 `javascript:false`，`executeJavaScript` 归零；WS 带 token、30s 心跳、1s→30s 退避、串行打印队列、原生 fetch 回写；服务端 `fastify.printAgent` 改挂根实例）；红线 4/5/7/9 **已清零**（2026-12-01 红线收口包：`/uploads/` 静态托管删除，改鉴权下载接口 + 恒 nosniff；SQL 控制台收敛为只读；四个提醒 GET 不再写库、推送移入 60s 后台扫描器；数值过滤统一 `numericCastGuard()` 排除 NULL/''/非数字）。截至本次提交，12 条硬红线全部落地，后续新代码一律按红线执行。

### 安全与权限
1. 禁止新建仅挂 `authMiddleware` 却未显式声明角色权限的写路由；所有新路由必须在 `server/src/middleware/routePolicy.js` 登记允许角色，并补齐角色矩阵测试。
2. 禁止把任何密钥/Token 类配置（`*.token`、`*_token`、`*secret*`）返回给非 admin 接口。
3. 禁止在 Electron `BrowserWindow` 中开启 `nodeIntegration: true` 或 `contextIsolation: false`；禁止用 `executeJavaScript` 拼接变量。
4. 禁止用户上传 `.html/.svg/.js` 并同源静态托管；所有文件下载必须经鉴权接口并加 `X-Content-Type-Options: nosniff`。
5. 禁止在 SQL 控制台放行任何写操作（仅允许只读查询）。

### 数据与事务
6. 凡涉及 2 条及以上 SQL 写操作，必须包裹在 `connection.js` 的 `tx(h => ...)` 内，且内部只用 `h.run / h.get / h.all`。
7. 禁止在 `GET` 路由里执行 `INSERT / UPDATE / DELETE`（除明确允许的登录/审计外）。
8. 禁止绕过 `db/refs.js` 的 `guardedDelete()` 直接物理删除有子表引用的主表记录。
9. 数值过滤使用 `CAST(x AS REAL)` 前，必须先排除 `NULL`、`''` 与非数字字符串，禁止空值被当成 `0`。

### 工程与测试
10. 禁止修改无关文件的注释与代码；禁止在仓库根目录新增 `verify_*.py` 或测试数据文件。
11. 任何 Bug 修复必须采用「先写必失败的复现测试 → 再修代码 → 测试转绿」的顺序，不允许口头声称已修复。
12. 任何变更完成后必须跑通：`cd server && node --test` 与 `cd client && npm run build`，并贴出实际终端输出。

## 机器硬门禁（第 2 层，2026-12-01 记录）

> 目标：让违规在测试/CI 里直接红灯，而不是靠自觉；放进 `npm test` 与 GitHub Actions。
1. **全路由权限防漏测试** ✅ 已落地（2026-12-01 包 C）：`server/test/route-policy.test.mjs`——Fastify `onRoute` 钩子收集全部已注册 `(METHOD, URL)`（`app.routeRegistry`），与 `routePolicy.js` 的 `ROUTE_POLICIES` 双向比对；漏登记 / 过期登记 / 写方法滥放 external 或 regulator → 红灯。新路由忘配权限，`node --test` 必红。
2. **违禁词静态检查** `scripts/lint-guardrails.mjs`（待建，约 20 行 Node）：扫到 `nodeIntegration:\s*true` 报错；`server/src/routes/` 下裸 `DELETE FROM` 不在白名单表则告警/报错；硬编码版本号多处不一致报错；根目录新出现 `verify_*.py` 报错。
3. **测试永远只跑临时隔离库**（已执行）：所有后端测试统一像 `p0.test.mjs` 一样用 `os.tmpdir()` 建临时 SQLite，绝不碰生产 `server/data/brc.db`。

## SPEC-001：分发任务单联动扣减库存（已实施，2026-12-01）

### 1. 目标与边界（只做这几件事）
- 创建分发任务单（POST /api/dist/orders）时，必须扣减对应的实物库存（inventory / freezer_sample）。
- **明确不做（防 AI 过度发挥）**：本期不做库存预留/锁库、不做物流接口对接、不改前端主题样式。

### 2. 前置条件与状态机（防脏数据）
- 仅当 `dist_request.status === 'approved'` 时允许生成分发任务单；`pending` / `in_review` / `rejected` 一律返回 400。
- 扣减数量 `qty` 必须为正整数；任一明细可用库存不足时，**整单拒绝（409 CONFLICT）**，不允许扣成负数或部分扣减。

### 3. 数据契约（写死入参/出参/表改动）
- 新增字段：`dist_order.stock_deducted` (INTEGER DEFAULT 0)，通过 `schema.js` 幂等迁移添加。
- `POST /api/dist/orders` 的 `items[]` 每项必填：`{ source: 'inventory' | 'freezer', sourceId: string, qty: number }`。
- 不破坏现有 `GET /api/dist/requests/:id` 的返回字段名。

### 4. 权限矩阵（必须穷举 6 种身份）
| 身份 | POST /api/dist/orders | GET /api/dist/requests/:id |
|---|---|---|
| 未登录 | 401 | 401 |
| external | 403 | 仅本人创建 200，他人 403 |
| regulator | 403 | 全部 200 |
| operator | 403 | 仅本人创建 200，他人 403 |
| approver | 403 | 全部 200 |
| admin | 200 | 全部 200 |

### 5. 事务、一致性与审计（写死底线）
- 扣减库存 + 写 `freezer_movement`（若来源为冻存）+ 插 `dist_order` 必须在同一个 `tx()` 内完成。
- 必须调用 `writeAudit()` 记录扣减前后数量快照。
- 删除或回滚场景：不允许物理删除已扣库的任务单；需提供撤销接口把数量加回。

### 6. 验收测试清单（AI 必须全部写成 node:test 且跑绿）
1. pending/rejected 申请单发任务单 → 400，库存不变。
2. 某一项库存不足 → 409，整单事务回滚，所有项库存均未扣减。
3. 正常出库 → 库存准确减少、`dist_order` 生成、`audit_log` 落库。
4. external / regulator / operator 调用 → 403。
5. 冻存部分出库（原 5 管取 2 管）→ 剩余 3 管，**绝不能整行删除**。

**现状核对（2026-12-01，实施前必读）**：
- `dist_order` 无 `stock_deducted` 列（`schema.js:377` 起的建表语句）。
- `POST /api/dist/orders`（`dist.js:259`）现仅 admin 可调，**不校验审批状态、不扣库存、不在事务内**。
- `GET /api/dist/requests/:id`（`dist.js:75`）现无归属校验——任何登录用户可读任意申请，与权限矩阵有差距，需一并收口。
- `inventory.quantity` 为 INTEGER；`freezer_sample.quantity` 为 REAL（「原 5 管取 2 管」按 INTEGER 管数语义处理）。
- `writeAudit()` 在 `server/src/lib/audit.js`；`freezer_movement` 表已存在（`schema.js:270`）。

**实施结果（2026-12-01）**：上述差距已全部清零——`dist_order.stock_deducted` 幂等迁移；`POST /api/dist/orders` 按 §2–§5 重写（approved 校验、items 契约、tx 扣减、409 整单回滚、审计扣减前后快照）；新增 `POST /api/dist/orders/:id/reverse`（撤销加回，不物理删除；重复撤销 409、历史未扣库单 400）；`GET /api/dist/requests/:id` 归属收口 + orders 增 `stockDeducted`（旧字段名不变）；`DELETE /api/dist/requests/:id` 对已扣库单 409；`check-inventory` items 附 `id`。验收：`server/test/dist-stock.test.mjs` 9 项先红后绿，全量 `node --test` 33/33，重启后真库 E2E 13/13（清理计数全 0）；前端 `Distribution.tsx` 的扣减明细改为从库存匹配结果勾选（冻存来源走 API），新增撤销按钮。详见 `README-操作说明.md` 第六十九节。

## 定位

CIP-CCCAP（国际马铃薯中心亚太中心）**种质资源管理系统**：局域网单机部署，SQLite 单库 + 多设备浏览器访问 + Windows 打印代理 + AI/MCP 接入。覆盖种质档案、性状字典、库存/冻存、组培继代、工单巡检、引进分发审批、标签设计与打印。
代码当前版本 **2.18**（含进行中的 2.19 P0「生产就绪改造」）。仓库根 `package.json` 的 `"version": "2.0.0"` 是占位，**不要当真**。

### 子模块职责

| 目录 | 干什么 |
|---|---|
| `server/` | Fastify 4 + `node:sqlite` 的 REST API；同时承载 `/ws/print-agent` WebSocket 通道、`POST /mcp` MCP 端点、`/api/health`；生产模式下静态托管 `client/dist` |
| `client/` | React 18 + TS + Vite 5 + Tailwind 3 的 SPA（PWA），双主题 brutalist / classic，22 个业务页 |
| `print-agent/` | Electron 桌面应用，跑在接热敏打印机的 Windows PC 上：用隐藏 BrowserWindow 渲染服务端下发的 `labelsHtml` 再打印 |
| `brc-mcp-server/` | stdio 形态 MCP server，把工具调用转发到 `/api/ai/query`；启动时按 token 作用域**只注册**该角色可用的工具 |
| `ggce-server/` | 上游 GRIN-Global Community Edition v2026.3.0 源码（Java/Gradle），仅作参考/独立部署用，**不参与本项目构建** |
| `skills/brc-nexus/` | 管理端 AI 接入指南 + 角色权限矩阵 |
| `docs/mcp-skill/` | 给外部申请者的 MCP 技能与配置样例 |

## 运行

包管理器 npm。Node **≥ 22.5**（依赖 `node:sqlite` 的 `DatabaseSync`；**本机 v26.13.0 LTS**，`C:\Program Files\nodejs\node.exe`，2026-11-09 经 winget 装 `OpenJS.NodeJS.LTS`）。v26 起 `node:sqlite` **无需** `--experimental-sqlite` 标志；v26.10 起 `undefined` 显式绑为 NULL（本项目 `connection.js` 已自行归一为 null，两边一致）。

```bash
npm run setup      # 装 server / client / print-agent 依赖
npm run dev        # 并发起 server(7800) + client(5173)
npm run build      # 只构建 client → client/dist
npm run print-agent
node --test server/test/p0.test.mjs   # 后端集成测试（不需起服务）
```

- 端口：server `7800`（`BRC_PORT`），client dev `5173`（vite 把 `/api`、`/ws` 代理到 7800）。
- 数据库：`server/data/brc.db`（`BRC_DB_PATH` 可覆盖），WAL 模式，旁挂 `brc.db-wal` / `brc.db-shm`。
- 其它数据：`server/data/uploads`（**不对外静态托管**；经 `GET /api/uploads/file/:storedName` 鉴权下载）、`server/data/backups`、`server/data/.jwt-secret`（gitignore）、`server/data/.restore-pending.json`（恢复标记）。
- 环境变量：`BRC_PORT`、`BRC_DB_PATH`、`BRC_LOG_LEVEL`、`BRC_DEBUG`（开启后 500 响应附 `detail`）、`JWT_SECRET`、`BRC_SERVER_URL` / `BRC_AGENT_TOKEN` / `BRC_AGENT_CONFIG`（print-agent；`BRC_AGENT_HEADLESS=1` 可无窗口跑 E2E）。
- 生产模式：server 会静态托管 `client/dist`（`wildcard: true` 实时读盘）→ **重新构建前端后无需重启 server**，刷新浏览器即可。

## 目录地图

```
server/src/db/schema.js     977 行：全部建表 + 幂等补列迁移 + 种子数据（改表结构几乎都动这里）
server/src/db/refs.js       跨表引用关系的**单一事实源**：block/cascade/revoke/audit 策略
server/src/db/connection.js node:sqlite 封装（run/get/all/tx/backupDb）
server/src/db/settings.js   app_setting 读取 + 内存缓存（改设置必须 clearSettingsCache）
server/src/routes/          23 个路由文件，一文件一模块
server/src/middleware/      auth(JWT+账号回查) / permissions(角色判定) / ipLimit(登录限流)
server/src/lib/audit.js     writeAudit()：业务关键操作的统一审计写点
client/src/pages/           22 个页面；`/find` 是找种质向导，`/db` 是数据库管理台
client/src/components/bitable/  多维表格（飞书形态，v2.15+）
client/src/lib/mcpd.ts      MCPD v2.1 描述符注册表 + 受控词表（SAMPSTAT/COLLSRC/MLSSTAT/ORIGCTY）
client/src/lib/controlFx.tsx 工作台控制室动效（useCountUp / LiveClock / Sparkline）
client/src/utils.ts         2787 行：中英 i18n `translations` + `t(key, lang)` + `cn()`
client/src/context/          AppContext（登录态 + 全局数据通道）、ThemeContext（主题）
verify_*.py / shots_*.py     根目录：Python API/UI 验证脚本与截图对比脚本
```

## 关键架构决策（做了什么 + 为什么）

1. **种质 = 4 个真实列 + 一个 JSON 列**。`accession` 只存 `primary_id/display_name/species/origin`，全部性状塞 `data_json`。为了加性状不用改表结构、支持自由增键；代价是所有查询走 `json_extract`，SQL 控制台里看不到性状（要在可视化模式看）。
2. **v2.7 数据库引擎迁移**：`sql.js`（内存库 + 5s 整库写盘）→ `node:sqlite` 原生 SQLite + WAL。原因是即时落盘、崩溃零丢失、大量附件下检索性能；旧 `brc.db` 是标准 SQLite 文件，直接打开，**无需数据迁移**。
3. **备份用 `VACUUM INTO`**：WAL 下 `copyFileSync` 不安全，`VACUUM INTO` 产出一致性快照且能被任意 SQLite 工具打开。
4. **删除策略在应用层做，不重建 SQLite 外键**（用户决策）。策略集 `block / cascade / revoke / audit` 定义在 `db/refs.js`，完整性扫描、删除拦截、孤儿对账三处共用。
5. **权限双层**：v2.12 起设置页「可见性矩阵」（界面层，可配置，按用户类型）+ 接口层硬防线（不可配置）；v2.19 包 C 起硬防线升级为**声明式全路由白名单**——`middleware/routePolicy.js` 是权限单一事实源，全局 `onRequest` 守卫对未登记 `/api/` 路由 fail-closed 500，handler 内既有判断保留为第二道防线（Excel 导入/整库导出/手动备份/操作员字典等仍仅 admin）。
6. **AI 双通道**：REST 网关 `POST /api/ai/query` + MCP `POST /mcp`（streamable HTTP，JSON-RPC，**不开 SSE**）。令牌角色化，服务端是最终裁决者——客户端伪造工具列表一律 403。MCP Server 启动时调 `GET /api/ai/tools` 只注册作用域内工具。
7. **MCP 提交申请与手工/向导同构**：`source='mcp'`、`created_by=令牌名`，同一审批流、同一 35 上限与黑名单。
8. **标签打印所见即所得**：设计器渲染 `labelsHtml` 原样交给打印代理渲染；旧版文本+二维码仅作兜底。
9. **双主题零 React 重渲染**：切 `document.documentElement.dataset.theme` 换 CSS 变量；19 个未迁移页面靠 `:root[data-theme="classic"]` 的 CSS retint 覆盖块自动跟随主题。
10. **多维表格按万行×千性状设计**：服务端分页/筛选/排序/分组，前端定高 spacer 窗口化（**不用 transform**，避免与 sticky 冲突），只传可见列。
11. **外部申请者访问尚未实现**（v2.9 决策备忘，`README-操作说明.md` 第五十一节）：VPN 进内网 vs 公网独立门户二选一未定；开通前必须先收紧当前对任意登录用户开放的读取面。

## 踩坑点 / 非显然约束

**版本号**
1. 版本硬编码在 6 处，改版必须同步：`server/src/index.js`(`/api/health`)、`server/src/routes/mcp.js`(`SERVER_VERSION`)、`client/src/pages/LoginPage.tsx`、`client/src/pages/Dashboard.tsx`(2 处)、`client/src/utils.ts`(`app.concept`)、`Workbench.tsx` 命令栏 eyebrow。`verify_v215.py` 等脚本还断言版本号。

**依赖与运行时**
2. `server/package.json` 仍声明 `sql.js`，但代码已全部迁到 `node:sqlite` —— 该依赖是残留；`Setup.tsx` 里「使用内置 sql.js 数据库」文案也已过期。
3. **已修复（v2.19 包 D）**：`print-agent/main.js` 曾用 `await import('node-fetch')` 回写 `/api/print/update`，该包未安装 → 回写必失败、`print_job` 永挂 `pending`。现改用 Node/Electron 内置 `fetch`，成功/失败/超时/异常四路径一律回写；`node-fetch` 已不再依赖，别再加回。
4. **已修复（v2.19 包 D）**：print-agent 的 WS 握手已带 `?token=`（`BRC_AGENT_TOKEN` 优先，其次 `config.json` 的 `token`；候选文件 `BRC_AGENT_CONFIG` → userData → 安装目录），`/api/print/update` 带 `Authorization: Bearer`。服务端配置 `print.agent_token` 后，令牌不符会被 `close(4001)` 拒绝，代理端按退避重试并打印可操作提示。未配置 `print.agent_token` 时仍是 fail-open（仅告警），投产前必须配置。
5. `fastify.printAgent` 是**单例全局**，同一时刻只接受一个代理连接；多台打印机须在同一台 PC 上。
5b. **Fastify 插件封装陷阱（v2.19 包 D E2E 实测）**：`fastify.printAgent` 必须挂在**根实例**上。插件回调里的 `fastify` 是封装子实例，写在子实例上 `printRoutes` 插件读不到 → `POST /api/print` 静默不发送任务（不报错）。`server/src/index.js` 已改用 `rootFastify`。代理注册后服务端回 `{type:'registered'}`，代理只有收到该确认才清零重连退避，否则 4001 会退化成每秒重试。

**数据模型**
6. `batch-update` 三态语义：值 `''` = **跳过**（Excel 空单元格兼容），值 `null` = **显式清空**（删 `data_json` 键），其他 = 写入。`mode:'replace'` 覆盖 / `'merge'` 只填空。`primaryId` 不可清空。
7. batch-update 的自定义键闸门：只有显式 `allowCustomKeys:true` 才允许未知表头按 `/^[A-Za-z0-9_]{1,64}$/` 写入 `data_json`；不置位默认拦截 —— 这是防 Excel 表头误拼的回归防护，别顺手去掉。
8. `bitable-query` 硬上限：filters ≤20、sort ≤3、columns ≤60、pageSize ≤500、分组 ≤500 组；字段名须过 `/^[A-Za-z0-9_]+$/` 才允许进 `json_extract` 插值；`RESERVED_JSON_KEYS` 里的服务端管理列不可当数据键。
9. `stockTotal` / `stockForms` 是 inventory 子查询算出的**伪字段**，不是真实列；排序时空值恒排最后（`created_at + id` 稳定 tiebreak）。
10. `ai_token.created_by` 存的是 **username 不是 id**（`refs.js` 里 parentKey 特例）。删用户走 `revoke`：置 `enabled=0` 保留台账，不物理删。
11. `created_at` 用 `datetime('now')` = **UTC**，而「今日/逾期」按本地时间算。v2.17 的 7 日活跃度桶因此要用 `-getTimezoneOffset()` 归一 —— 任何跨时区统计都要注意。

**数据库 / schema**
12. SQLite `ALTER TABLE ADD COLUMN` 的 DEFAULT 必须是常量，`datetime('now')` 不行 → 加带默认时间的列要先加无默认列再回填，路由显式写时间。`schema.js` 的迁移套路是「幂等 + `PRAGMA table_info` 判存在」。
13. `schema.js` 里的 `FOREIGN KEY` 声明写在 `CREATE TABLE IF NOT EXISTS` 内，对**既有库从未生效**。历史孤儿用 `node server/scripts/reconcile-orphans.mjs`（默认只读，`--apply` 才改数据，会先备份 + 写审计）。
14. `app_setting` 参数走 `db/settings.js` 的内存缓存。改完设置必须 `clearSettingsCache()`（`PUT /api/settings` 已调），否则不生效。
15. `user_setting`（个人偏好）只接受白名单 key：`wb.modules / ui.sidebar / ui.navOrder / ui.theme`（`routes/mySettings.js` 的 `ALLOWED_KEYS`）—— 新增个人设置项必须同步改白名单。
16. 删除种质/工单/房间一律走 `db/refs.js` 的 `guardedDelete()`，否则绕过 block 策略（种质有库存或冻存样本时**禁止删除**）。
17. 备份→恢复是**两阶段**：`POST /api/dbadmin/restore` 只写 `data/.restore-pending.json` 标记，**必须重启 server 才生效**。见 `server/docs/backup-restore-runbook.md`。
18. 自动备份默认**关闭**（`backup.enabled` 默认 false），需在设置里开；间隔/保留天数分别是 `backup.interval_hours`(24)、`backup.retention_days`(30)。
19. 数据库管理台 SQL 控制台**只读**（v2.19 红线收口）：一切写语句（含 `DENY_CRUD` 五表之外的普通表）一律 403 `READONLY_CONSOLE`；DDL、多语句、`ATTACH`、`VACUUM`、危险 PRAGMA 一律拒绝。行级编辑走 `POST /api/dbadmin/row`（独立功能，带 confirm + 审计），不是控制台的旁路。
20. 巡检「指派给我」过滤在 **JS 侧**做（历史原因：sql.js 不支持相关子查询里的 `json_each`，会返回空结果）—— 不要改回 SQL 过滤。
20b. **数据完整性包 B（v2.19，2026-12-01）**：`accession.primary_id` 唯一索引是**防御式迁移**——`schema.js` 启动时先查重复，有重复则告警跳过建索引（不静默删数、不阻断启动），清理重复后重启自动补建；POST/PUT `/api/accessions` 撞号回 409，INSERT 的 try/catch 兜住并发窗口。dbadmin SQL 控制台直插/改号撞号会报唯一约束错误，属预期行为。
20c. **改名级联登记表**：凡存 username 的列必须登记进 `routes/auth.js` 的 `RENAME_CASCADE_SQL`（当前 **23 条**，2026-12-01 已全库补齐）；`audit_log` / `login_log` 有意不级联（审计留旧名）；`dist_order.handler`、`subculture_event.operator` 是界面手填自由文本不是登录名引用，不级联；`login_lock.username` 必须级联（否则改名可绕过仍生效的锁定）。漏登 = 改名后出现悬空引用。
20d. **房间库存替换必须整体事务**：`PUT /api/rooms/:id` 的「清空+重灌」走 `tx()`，审计在事务提交后写——审计失败不回滚已提交库存。别再拆回逐条裸写。
20e. `GET /api/rooms` 已去 N+1（一次查全量 inventory 在 JS 分组，items 带 roomId）；不要改回逐房间查询。

**安全**
21. JWT 密钥不能用硬编码默认值：优先 `JWT_SECRET` env，否则读写 `server/data/.jwt-secret`（随机生成、gitignore）。换密钥 = 所有人重新登录。
22. 令牌/密码明文**只显示一次**；`ai_token` 只存 sha256（`token_hash`），丢了只能重建，没有找回路径。
23. `authMiddleware` 每次都回查 `user` 行：账号被删或 `status` 为 `disabled`/`pending`，JWT 立刻失效。
24. 角色判定在 `middleware/permissions.js`：`admin` / `user_type = operator|approver|regulator|external`。`canApprove` = admin 或 approver；`readOnlyGuard` 只挡 regulator。
24b. **安全包 A（v2.19，2026-12-01）**：`GET /api/settings` 对非 admin 脱敏 token/secret/password/api_key 键（勿移除，设置页依赖 admin 全量）；`/api/uploads` 走 `ALLOWED_UPLOAD_EXTS` 白名单（新增类型先评估可执行性，**不要加回 svg/html/xml**）；**`/uploads/` 静态托管已删除**（红线收口），下载统一走 `GET /api/uploads/file/:storedName`（鉴权 + 查库 + 路径逃逸校验 + 恒 nosniff + inline/attachment 白名单）；SQL 控制台已收敛为只读（见踩坑点 19）；`POST /api/print` 拒绝 external/regulator。
24c. **声明式权限登记（v2.19 包 C，2026-12-01）**：任何新路由（含 `/mcp`、`/ws/*`、静态挂载）必须在 `server/src/middleware/routePolicy.js` 的 `ROUTE_POLICIES` 登记 `kind`（public/token/roles）+ `allow` + `note`；漏登记 = 运行时恒 500 `ROUTE_POLICY_MISSING`（fail-closed）+ `node --test` 红灯（C-1 双向比对）。删除/改名路由要同步删登记项，否则过期登记同样红灯（确需保留的条件路由标 `optional: true`）。写方法放行 `external` 必须标 `externalOk`、放行 `regulator` 必须标 `readOnlyOk`（C-2 强制）；`HEAD` 按对应 `GET` 策略解析。`authMiddleware` 顶部的 `if (request.user) return;` 短路依赖 policyGuard 先行验签——若调整钩子顺序，停用账号回查语义不得丢失（C-4f 锁定）。
24d. **提醒推送与 GET 分离（v2.19 红线收口，2026-12-01）**：`/api/intro/quarantine/reminders`、`/api/intro/qualification/reminders`、`/api/operations/overdue`、`/api/dist/reminders` 四个 GET **只读**返回；`sys_message` 推送由 `index.js` 的 60s 后台扫描器 `checkIntroReminders()` / `scanOperationOverdue()` / `checkDistReminders()` 负责。新增提醒不要塞回 GET（红线 7），照此拆「只读收集 + 扫描器推送」并补测试。
24e. **数值过滤统一走 `numericCastGuard()`（v2.19 红线收口，2026-12-01）**：`server/src/routes/query.js` 导出的守卫排除 `NULL`、`''`、非数字文本后再 `CAST(... AS REAL)`；`buildConditionClause` 与 `buildBitableFilterClause` 的数字比较已统一使用。新增任何数值比较（含 MCP 侧复用）都复用该函数，不要裸写 `CAST`（红线 9）。排序/分组里的 `CAST` 另有空值排最后逻辑，不在此守卫范围。

**前端**
25. Tailwind 摇树：`.t-input` / `.t-card` 若无 JSX 直接引用会被编译剔除，真实样式由别名 `.glass-input { @apply t-input }` / `.glass-panel { @apply t-card }` 承载。verify 脚本断言的是 `.glass-input`，不是 `.t-input`。
26. CSS 注释里**不能出现 `*/`**（曾让 postcss 报 `Unexpected '/'`）。
27. `client/src/api.ts`：无 body 的 POST/DELETE **不能**带 `Content-Type: application/json`，Fastify 会判 400。
28. PWA：主 JS 约 3.1MB，`vite.config.ts` 里 `maximumFileSizeToCacheInBytes` 提到 5MB 才不炸；改前端后 PWA 可能仍走旧缓存。
29. 主题持久化在 `user_setting.ui.theme`；`verify_ui_v213.py` 依赖前一个脚本留下的主题状态，v2.16 起需前置 API 重置为 brutalist，否则假红。**脚本之间有顺序依赖**。
30. **Excel 导入链路契约**：`/api/excel/upload` 响应必须含完整 `rows`（前端 `excelRows` 靠它提交 import，缺了 IMPORT 按钮静默无效）；`importExcel` 的事务走 connection.js 的模块级 `tx(fn)`——`DatabaseSync` **没有** `.transaction()`（那是 better-sqlite3 的 API）。`/api/excel/import` 是 JSON body，受 Fastify 默认 1 MiB bodyLimit 限制。导入的去重/更新按 **`primary_id`（业务编号）匹配**，不是内部 `id`——界面建的行 `id` 是 UUID（`routes/accessions.js`），导入新行也用 UUID；把编号直接当 `id` 写会和界面建的行撞不上、复制出重复行（2026-11-27 实测过 12 对）。

## 验证方式

```bash
# 后端集成测试（node:test + fastify.inject，自动用临时 DB，不需起服务）
cd server && node --test test/p0.test.mjs
cd server && node --test test/integrity.test.mjs   # 数据完整性包 B：事务/改名级联/primary_id 判重/索引
cd server && node --test test/redline.test.mjs     # 红线 4/5/7/9 回归：下载鉴权/控制台只读/GET 不写库/空值守卫
cd print-agent && node --test test/                # 代理加固回归：配置/退避/队列/回写/红线 3 静态守卫

# API 层验证（需 server 在 7800 运行；用硬编码 admin/admin123 登录）
python verify_v215.py        # 多维表格契约、筛选与 sqlite 直查对照、权限、自由增键
python verify_v211.py        # v2.11 特性

# UI 层验证（Playwright）
python verify_ui_v218.py     # 语义 token + 双主题 + 冻结不变量
python verify_ui_v216.py

# 视觉比对
python shots_v217.py

# 孤儿对账（默认只读）
node server/scripts/reconcile-orphans.mjs
```

**验证脚本跑在生产库上**：`verify_*.py` 用 `admin/admin123` 登录真实服务器，部分脚本还直接用 `sqlite3` 打开 `server/data/brc.db` 对账。跑之前先备份。

改动后快速自检：改后端 → `node --test server/test/p0.test.mjs server/test/integrity.test.mjs server/test/redline.test.mjs` + 起 server 跑 `verify_v215.py`；改前端 → `cd client && npm run build` → 刷新浏览器（server 实时读 `client/dist`，无需重启）→ 跑对应 `verify_ui_*.py`。

## 文档位置

- `README-操作说明.md`（95KB，仓库根）—— **最权威的决策记录**。第 1–10 节是快速开始/架构/目录；第 44–64 节逐版本累加「由来 → 做了什么 → 验证 → 明确不做」。**注意头部写的「版本：2.8.0」已过期**，正文内容仍然有效。
- `server/docs/backup-restore-runbook.md` —— 备份/恢复演练手册（数据文件位置表在第 0 节）。
- `docs/mcp-skill/SKILL.md` —— 面向申请者的 MCP 技能（含 35 上限等硬性规则）。
- `skills/brc-nexus/SKILL.md` —— 面向管理员的 AI 接入指南 + 角色权限矩阵。
- `brc-mcp-server/README-接入说明.md` —— MCP Server 接入细节。
- 仓库**没有** `docs/specs/` 与 `docs/plans/`；设计决策都写在 `README-操作说明.md` 正文里。
- `_tmp_*`、`backups/`、`shots*/` 是临时产物目录，**不要翻**。
