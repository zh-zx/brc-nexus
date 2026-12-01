// v2.19 包 C：RBAC 收口——全路由权限登记表（单一事实源）。
//
// 约定（对应 CLAUDE.md 硬红线 1 与机器硬门禁 1）：
//   1. 每条 Fastify 路由都必须在这里登记 kind 与允许身份；server/test/route-policy.test.mjs
//      会把「已注册路由 ↔ 本表」做双向比对，漏登记 / 过期登记直接红灯。
//   2. 写方法（POST/PUT/DELETE/PATCH）若放行 external 必须标记 externalOk（并说明理由）；
//      若放行 regulator 必须标记 readOnlyOk（仅限读语义 POST 与会话类动作）。
//   3. kind 语义：
//      - public ：无需登录（health / 登录注册 / 静态资源）；
//      - token  ：由路由内部自行鉴权（AI 令牌、打印代理共享密钥、WebSocket 握手）；
//      - roles  ：由本守卫按 allow 列表裁决；未登录 401，身份不匹配 403。
//
// 身份口径：role === 'admin' → admin；否则取 user_type（operator/approver/regulator/external，
// 未知/空按 operator，与 middleware/permissions.js 的既有语义一致）。
import { authMiddleware } from './auth.js';

export const IDENTITIES = ['admin', 'operator', 'approver', 'regulator', 'external'];

const ALL = [...IDENTITIES];                                  // 全员（含外部申请者）
const STAFF = ['admin', 'operator', 'approver'];              // 内部人员（写/审批侧动作）
const STAFF_R = ['admin', 'operator', 'approver', 'regulator']; // 业务读面（监管方只读可见）
const WRITE = ['admin', 'operator'];                          // 常规业务写
const APPROVE = ['admin', 'approver'];                        // 审批动作
const ADMIN = ['admin'];                                      // 管理面
// 申请入口：外部申请者自行创建/编辑申请与附件（不含监管方）
const APPLICANT = ['admin', 'operator', 'approver', 'external'];

export const ROUTE_POLICIES = [
  // ---- 健康检查 ----
  { method: 'GET', path: '/api/health', kind: 'public', note: '健康检查（监控/部署探活）' },

  // ---- 认证 ----
  { method: 'GET', path: '/api/auth/status', kind: 'public', note: '初始化状态（登录页判断是否首次部署）' },
  { method: 'POST', path: '/api/auth/setup', kind: 'public', note: '首次创建管理员（handler 校验仅当无 admin）' },
  { method: 'POST', path: '/api/auth/register', kind: 'public', note: '自助注册（落 pending 待审核）' },
  { method: 'POST', path: '/api/auth/login', kind: 'public', note: '登录（附登录限流）' },
  { method: 'POST', path: '/api/auth/logout', kind: 'roles', allow: ALL, externalOk: true, readOnlyOk: true, note: '登出为会话动作，与业务写权限无关' },
  { method: 'GET', path: '/api/auth/me', kind: 'roles', allow: ALL, note: '当前登录人资料' },
  { method: 'PUT', path: '/api/my/profile', kind: 'roles', allow: ALL, externalOk: true, readOnlyOk: true, note: '个人资料维护，非业务写' },

  // ---- 个人设置（白名单 key） ----
  { method: 'GET', path: '/api/my/settings', kind: 'roles', allow: ALL, note: '个人偏好读取' },
  { method: 'PUT', path: '/api/my/settings', kind: 'roles', allow: ALL, externalOk: true, readOnlyOk: true, note: '个人偏好保存（handler 另有只读守卫）' },

  // ---- 站内消息 ----
  { method: 'GET', path: '/api/messages', kind: 'roles', allow: ALL, note: '本人消息列表' },
  { method: 'GET', path: '/api/messages/unread-count', kind: 'roles', allow: ALL, note: '本人未读数' },
  { method: 'POST', path: '/api/messages/:id/read', kind: 'roles', allow: ALL, externalOk: true, readOnlyOk: true, note: '标记已读（会话动作）' },
  { method: 'POST', path: '/api/messages/read-all', kind: 'roles', allow: ALL, externalOk: true, readOnlyOk: true, note: '全部已读（会话动作）' },
  { method: 'DELETE', path: '/api/messages/:id', kind: 'roles', allow: ADMIN, note: '删除消息（handler 限 admin）' },

  // ---- 种质档案 ----
  { method: 'GET', path: '/api/accessions', kind: 'roles', allow: STAFF_R, note: '种质列表（业务读面，外部申请者不开放）' },
  { method: 'GET', path: '/api/accessions/search', kind: 'roles', allow: STAFF_R, note: '种质搜索' },
  { method: 'GET', path: '/api/accessions/count', kind: 'roles', allow: STAFF_R, note: '种质计数' },
  { method: 'GET', path: '/api/accessions/fields', kind: 'roles', allow: STAFF_R, note: '字段定义' },
  { method: 'GET', path: '/api/accessions/template', kind: 'roles', allow: APPROVE, note: '导入模板下载（handler 限 canApprove）' },
  { method: 'GET', path: '/api/accessions/:id', kind: 'roles', allow: STAFF_R, note: '种质详情' },
  { method: 'GET', path: '/api/accessions/:id/omics', kind: 'roles', allow: STAFF_R, note: '组学预留块读取' },
  { method: 'POST', path: '/api/accessions/:id/omics', kind: 'roles', allow: ADMIN, note: '组学预留块写入（handler 限 admin）' },
  { method: 'DELETE', path: '/api/omics/:id', kind: 'roles', allow: ADMIN, note: '组学块删除（handler 限 admin）' },
  { method: 'POST', path: '/api/accessions', kind: 'roles', allow: WRITE, note: '录入种质（v2.19 收口：approver/external/regulator 不可录入）' },
  { method: 'PUT', path: '/api/accessions/:id', kind: 'roles', allow: WRITE, note: '编辑种质（同上收口）' },
  { method: 'DELETE', path: '/api/accessions/:id', kind: 'roles', allow: ADMIN, note: '删除种质（guardedDelete，handler 限 admin）' },
  { method: 'POST', path: '/api/accessions/batch-update', kind: 'roles', allow: APPROVE, note: '批量更新（审批人权限，handler canApprove）' },
  { method: 'POST', path: '/api/accessions/query', kind: 'roles', allow: STAFF_R, readOnlyOk: true, note: '只读查询（POST 仅为传参）' },
  { method: 'POST', path: '/api/accessions/bitable-query', kind: 'roles', allow: STAFF_R, readOnlyOk: true, note: '多维表格查询（只读语义）' },
  { method: 'GET', path: '/api/accessions/trait-values', kind: 'roles', allow: STAFF_R, note: '性状取值枚举' },

  // ---- 性状字典 ----
  { method: 'GET', path: '/api/traits', kind: 'roles', allow: STAFF_R, note: '性状定义读取' },
  { method: 'POST', path: '/api/traits', kind: 'roles', allow: ADMIN, note: '性状定义为全局字典，仅 admin 可写' },
  { method: 'PUT', path: '/api/traits/:id', kind: 'roles', allow: ADMIN, note: '性状定义修改（字典类）' },
  { method: 'DELETE', path: '/api/traits/:id', kind: 'roles', allow: ADMIN, note: '性状定义删除（字典类）' },

  // ---- AI 接入 ----
  { method: 'GET', path: '/api/ai/tools', kind: 'token', note: 'AI 令牌自鉴权（aiAuth），按作用域返回工具' },
  { method: 'POST', path: '/api/ai/query', kind: 'token', note: 'AI 令牌自鉴权（aiAuth）' },
  { method: 'GET', path: '/api/ai/tokens', kind: 'roles', allow: ADMIN, note: 'AI 令牌管理（handler 限 admin）' },
  { method: 'POST', path: '/api/ai/tokens', kind: 'roles', allow: ADMIN, note: 'AI 令牌创建（handler 限 admin）' },
  { method: 'POST', path: '/api/ai/tokens/:id/status', kind: 'roles', allow: ADMIN, note: 'AI 令牌启停（handler 限 admin）' },
  { method: 'GET', path: '/api/ai/token', kind: 'roles', allow: ADMIN, note: 'AI 令牌详情（handler 限 admin）' },
  { method: 'POST', path: '/api/ai/token', kind: 'roles', allow: ADMIN, note: 'AI 令牌生成（handler 限 admin）' },

  // ---- MCP（JSON-RPC，令牌自鉴权） ----
  { method: 'POST', path: '/mcp', kind: 'token', note: 'MCP 数据面：Bearer→sha256→ai_token 自鉴权+限流' },
  { method: 'GET', path: '/mcp', kind: 'token', note: 'MCP 仅支持 POST（GET 恒 405）' },

  // ---- 审计 / 登录日志 / 统计 ----
  { method: 'GET', path: '/api/audit-log', kind: 'roles', allow: ADMIN, note: '审计日志（handler 限 admin）' },
  { method: 'GET', path: '/api/login-log', kind: 'roles', allow: ADMIN, note: '登录日志（handler 限 admin）' },
  { method: 'GET', path: '/api/stats/overview', kind: 'roles', allow: STAFF_R, note: '总览统计' },

  // ---- 冻存设备与温度记录 ----
  { method: 'GET', path: '/api/cryo/devices', kind: 'roles', allow: STAFF_R, note: '设备列表' },
  { method: 'POST', path: '/api/cryo/devices', kind: 'roles', allow: ADMIN, note: '设备登记（handler 限 admin）' },
  { method: 'PUT', path: '/api/cryo/devices/:id', kind: 'roles', allow: ADMIN, note: '设备修改（handler 限 admin）' },
  { method: 'DELETE', path: '/api/cryo/devices/:id', kind: 'roles', allow: ADMIN, note: '设备删除（handler 限 admin）' },
  { method: 'GET', path: '/api/cryo/records', kind: 'roles', allow: STAFF_R, note: '温度记录' },
  { method: 'POST', path: '/api/cryo/records', kind: 'roles', allow: WRITE, note: '温度记录录入（handler readOnlyGuard 已挡监管方）' },
  { method: 'POST', path: '/api/cryo/records/:id/correct-time', kind: 'roles', allow: WRITE, note: '记录时间更正（v2.19 收口：监管方只读）' },
  { method: 'GET', path: '/api/cryo/alarms', kind: 'roles', allow: STAFF_R, note: '温度告警列表' },
  { method: 'POST', path: '/api/cryo/alarms', kind: 'roles', allow: WRITE, note: '告警上报（handler readOnlyGuard）' },
  { method: 'POST', path: '/api/cryo/alarms/:id/resolve', kind: 'roles', allow: WRITE, note: '告警处置（handler readOnlyGuard）' },
  { method: 'GET', path: '/api/cryo/export', kind: 'roles', allow: STAFF_R, note: '温度记录导出' },
  { method: 'GET', path: '/api/cryo/status', kind: 'roles', allow: STAFF_R, note: '设备状态汇总' },

  // ---- 数据库管理台（全部 admin） ----
  { method: 'GET', path: '/api/dbadmin/tables', kind: 'roles', allow: ADMIN, note: '表清单' },
  { method: 'GET', path: '/api/dbadmin/tables/:table', kind: 'roles', allow: ADMIN, note: '表结构与数据' },
  { method: 'POST', path: '/api/dbadmin/query', kind: 'roles', allow: ADMIN, note: 'SQL 控制台' },
  { method: 'GET', path: '/api/dbadmin/export', kind: 'roles', allow: ADMIN, note: '整库导出' },
  { method: 'POST', path: '/api/dbadmin/backup', kind: 'roles', allow: ADMIN, note: '手动备份' },
  { method: 'POST', path: '/api/dbadmin/maintenance', kind: 'roles', allow: ADMIN, note: '维护操作' },
  { method: 'GET', path: '/api/dbadmin/integrity', kind: 'roles', allow: ADMIN, note: '完整性检查' },
  { method: 'POST', path: '/api/dbadmin/row', kind: 'roles', allow: ADMIN, note: '行级编辑' },
  { method: 'GET', path: '/api/dbadmin/restore-status', kind: 'roles', allow: ADMIN, note: '恢复状态' },
  { method: 'POST', path: '/api/dbadmin/restore', kind: 'roles', allow: ADMIN, note: '两阶段恢复（标记后重启生效）' },

  // ---- 引进申请（intro） ----
  { method: 'GET', path: '/api/intro/approval-flow', kind: 'roles', allow: ALL, note: '审批流展示（申请页需要）' },
  { method: 'PUT', path: '/api/intro/approval-flow', kind: 'roles', allow: ADMIN, note: '审批流配置' },
  { method: 'GET', path: '/api/intro/requests', kind: 'roles', allow: ALL, note: '申请列表（handler 对非审批/监管方仅返回本人）' },
  { method: 'GET', path: '/api/intro/requests/:id', kind: 'roles', allow: ALL, note: '申请明细（handler 校验归属：申请人本人或审批/监管方）' },
  { method: 'POST', path: '/api/intro/requests', kind: 'roles', allow: APPLICANT, externalOk: true, note: '创建引进申请（外部申请者入口）' },
  { method: 'PUT', path: '/api/intro/requests/:id', kind: 'roles', allow: APPLICANT, externalOk: true, note: '编辑申请（handler 限 pending）' },
  { method: 'DELETE', path: '/api/intro/requests/:id', kind: 'roles', allow: ADMIN, note: '删除申请' },
  { method: 'POST', path: '/api/intro/requests/:id/approve', kind: 'roles', allow: APPROVE, note: '审批（handler canApprove）' },
  { method: 'POST', path: '/api/intro/quarantine', kind: 'roles', allow: ADMIN, note: '隔离检疫登记（handler 限 admin）' },
  { method: 'POST', path: '/api/intro/quarantine/:id/result', kind: 'roles', allow: ADMIN, note: '检疫结果（handler 限 admin）' },
  { method: 'GET', path: '/api/intro/quarantine/reminders', kind: 'roles', allow: STAFF_R, note: '检疫到期提醒' },
  { method: 'GET', path: '/api/intro/qualification/reminders', kind: 'roles', allow: STAFF_R, note: '资质到期提醒' },

  // ---- 分发申请（dist） ----
  { method: 'GET', path: '/api/dist/approval-flow', kind: 'roles', allow: ALL, note: '审批流展示' },
  { method: 'PUT', path: '/api/dist/approval-flow', kind: 'roles', allow: ADMIN, note: '审批流配置' },
  { method: 'GET', path: '/api/dist/requests', kind: 'roles', allow: ALL, note: '申请列表（handler 对非审批/监管方仅返回本人）' },
  { method: 'GET', path: '/api/dist/requests/:id', kind: 'roles', allow: ALL, note: '申请明细（SPEC-001 收口归属校验）' },
  { method: 'POST', path: '/api/dist/requests', kind: 'roles', allow: APPLICANT, externalOk: true, note: '创建分发申请（外部申请者入口）' },
  { method: 'PUT', path: '/api/dist/requests/:id', kind: 'roles', allow: APPLICANT, externalOk: true, note: '编辑申请（handler 限 pending）' },
  { method: 'DELETE', path: '/api/dist/requests/:id', kind: 'roles', allow: ADMIN, note: '删除申请（handler 限 admin）' },
  { method: 'POST', path: '/api/dist/requests/:id/approve', kind: 'roles', allow: APPROVE, note: '审批（handler canApprove）' },
  { method: 'POST', path: '/api/dist/check-inventory', kind: 'roles', allow: STAFF_R, readOnlyOk: true, note: '库存匹配查询（只读语义 POST）' },
  { method: 'POST', path: '/api/dist/orders', kind: 'roles', allow: ADMIN, note: '生成分发任务单+扣库存（SPEC-001 矩阵：仅 admin）' },
  { method: 'POST', path: '/api/dist/orders/:id/reverse', kind: 'roles', allow: ADMIN, note: '撤销任务单回加库存（SPEC-001）' },
  { method: 'POST', path: '/api/dist/tracking', kind: 'roles', allow: STAFF, note: '使用跟踪回传（handler readOnlyGuard）' },
  { method: 'GET', path: '/api/dist/trace/:reqNo', kind: 'roles', allow: ALL, note: '凭申请编号追溯（外部申请者查询进度）' },
  { method: 'GET', path: '/api/dist/reminders', kind: 'roles', allow: STAFF_R, note: '分发/跟踪到期提醒' },

  // ---- Excel 导入导出（全 admin） ----
  { method: 'POST', path: '/api/excel/upload', kind: 'roles', allow: ADMIN, note: 'Excel 上传（handler 限 admin）' },
  { method: 'POST', path: '/api/excel/import', kind: 'roles', allow: ADMIN, note: 'Excel 导入（handler 限 admin）' },
  { method: 'GET', path: '/api/excel/uploads', kind: 'roles', allow: ADMIN, note: '上传记录（handler 限 admin）' },

  // ---- 冻存库位 ----
  { method: 'GET', path: '/api/freezer/config', kind: 'roles', allow: STAFF_R, note: '冻存配置读取' },
  { method: 'PUT', path: '/api/freezer/config', kind: 'roles', allow: ADMIN, note: '冻存配置修改（handler 限 admin）' },
  { method: 'GET', path: '/api/freezer/box/:boxNo', kind: 'roles', allow: STAFF_R, note: '冻存盒详情' },
  { method: 'GET', path: '/api/freezer/boxes', kind: 'roles', allow: STAFF_R, note: '冻存盒列表' },
  { method: 'GET', path: '/api/freezer/scan', kind: 'roles', allow: STAFF_R, note: '扫码定位' },
  { method: 'POST', path: '/api/freezer/checkin', kind: 'roles', allow: WRITE, note: '入库（v2.19 收口：监管方只读）' },
  { method: 'POST', path: '/api/freezer/move', kind: 'roles', allow: WRITE, note: '移库（v2.19 收口）' },
  { method: 'POST', path: '/api/freezer/checkout', kind: 'roles', allow: WRITE, note: '出库（v2.19 收口）' },
  { method: 'POST', path: '/api/freezer/count', kind: 'roles', allow: WRITE, note: '盘点记录（v2.19 收口）' },
  { method: 'GET', path: '/api/freezer/movements', kind: 'roles', allow: STAFF_R, note: '出入库流水（handler 对非 admin 仅返回本人）' },

  // ---- 巡检 ----
  { method: 'GET', path: '/api/inspections', kind: 'roles', allow: STAFF_R, note: '巡检任务列表' },
  { method: 'POST', path: '/api/inspections', kind: 'roles', allow: ADMIN, note: '巡检任务创建（handler 限 admin）' },
  { method: 'PUT', path: '/api/inspections/:id', kind: 'roles', allow: ADMIN, note: '巡检任务修改（handler 限 admin）' },
  { method: 'POST', path: '/api/inspections/:id/status', kind: 'roles', allow: ADMIN, note: '任务状态流转（handler 限 admin）' },
  { method: 'GET', path: '/api/inspections/:id/records', kind: 'roles', allow: STAFF_R, note: '巡检记录读取' },
  { method: 'POST', path: '/api/inspections/:id/records', kind: 'roles', allow: STAFF_R, readOnlyOk: true, note: '巡检记录填写（被指派人/监管方在 handler 校验，属监管职责）' },
  { method: 'GET', path: '/api/inspections/:id/checklist', kind: 'roles', allow: STAFF_R, note: '巡检清单' },

  // ---- 操作记录 ----
  { method: 'GET', path: '/api/operation-steps', kind: 'roles', allow: STAFF_R, note: '操作步骤字典读取' },
  { method: 'POST', path: '/api/operation-steps', kind: 'roles', allow: ADMIN, note: '操作步骤字典写（handler 限 admin）' },
  { method: 'PUT', path: '/api/operation-steps/:id', kind: 'roles', allow: ADMIN, note: '操作步骤修改（handler 限 admin）' },
  { method: 'DELETE', path: '/api/operation-steps/:id', kind: 'roles', allow: ADMIN, note: '操作步骤删除（handler 限 admin）' },
  { method: 'GET', path: '/api/operations', kind: 'roles', allow: STAFF_R, note: '操作记录列表' },
  { method: 'GET', path: '/api/operations/:id', kind: 'roles', allow: STAFF_R, note: '操作记录详情' },
  { method: 'GET', path: '/api/operations/overdue', kind: 'roles', allow: STAFF_R, note: '逾期操作' },
  { method: 'GET', path: '/api/operations/export', kind: 'roles', allow: STAFF_R, note: '操作记录导出' },
  { method: 'POST', path: '/api/operations', kind: 'roles', allow: WRITE, note: '操作记录提交（handler readOnlyGuard）' },
  { method: 'POST', path: '/api/operations/:id/review', kind: 'roles', allow: ADMIN, note: '操作复核（handler 限 admin）' },
  { method: 'POST', path: '/api/operations/:id/correct-time', kind: 'roles', allow: WRITE, note: '时间更正（v2.19 收口：监管方只读）' },

  // ---- 打印 ----
  { method: 'POST', path: '/api/print', kind: 'roles', allow: STAFF, note: '提交打印（handler 另拒 external/regulator）' },
  { method: 'GET', path: '/api/print/status/:jobId', kind: 'roles', allow: STAFF_R, note: '打印任务状态' },
  { method: 'GET', path: '/api/print/queue', kind: 'roles', allow: STAFF_R, note: '打印队列' },
  { method: 'POST', path: '/api/print/update', kind: 'token', note: '打印代理状态回写（共享密钥 checkPrintAgentToken）' },
  { method: 'GET', path: '/api/subculture-events', kind: 'roles', allow: STAFF_R, note: '继代事件流水' },

  // ---- 系统设置 / 字典 / 备份 ----
  { method: 'GET', path: '/api/settings', kind: 'roles', allow: ALL, note: '系统设置读取（非 admin 由 handler 脱敏 token/secret）' },
  { method: 'PUT', path: '/api/settings', kind: 'roles', allow: ADMIN, note: '系统设置修改（handler 限 admin）' },
  { method: 'GET', path: '/api/backups', kind: 'roles', allow: ADMIN, note: '备份列表（handler 限 admin）' },
  { method: 'POST', path: '/api/backup', kind: 'roles', allow: ADMIN, note: '手动备份（handler 限 admin）' },
  { method: 'GET', path: '/api/export', kind: 'roles', allow: ADMIN, note: '整库导出（handler 限 admin）' },
  { method: 'GET', path: '/api/rooms', kind: 'roles', allow: STAFF_R, note: '房间与库存' },
  { method: 'POST', path: '/api/rooms', kind: 'roles', allow: ADMIN, note: '房间创建（v2.19 收口：管理面）' },
  { method: 'PUT', path: '/api/rooms/:id', kind: 'roles', allow: ADMIN, note: '房间库存整房重灌（事务，v2.19 收口）' },
  { method: 'DELETE', path: '/api/rooms/:id', kind: 'roles', allow: ADMIN, note: '房间删除（guardedDelete，v2.19 收口）' },
  { method: 'GET', path: '/api/operators', kind: 'roles', allow: STAFF_R, note: '操作员字典' },
  { method: 'POST', path: '/api/operators', kind: 'roles', allow: ADMIN, note: '操作员新增（handler 限 admin）' },
  { method: 'DELETE', path: '/api/operators/:id', kind: 'roles', allow: ADMIN, note: '操作员删除（handler 限 admin）' },
  { method: 'GET', path: '/api/media-types', kind: 'roles', allow: STAFF_R, note: '培养基字典' },
  { method: 'POST', path: '/api/media-types', kind: 'roles', allow: ADMIN, note: '培养基新增（handler 限 admin）' },
  { method: 'DELETE', path: '/api/media-types/:id', kind: 'roles', allow: ADMIN, note: '培养基删除（handler 限 admin）' },
  { method: 'GET', path: '/api/templates', kind: 'roles', allow: STAFF_R, note: '标签模板读取' },
  { method: 'POST', path: '/api/templates', kind: 'roles', allow: ADMIN, note: '标签模板创建（v2.19 收口：管理面）' },
  { method: 'DELETE', path: '/api/templates/:id', kind: 'roles', allow: ADMIN, note: '标签模板删除（v2.19 收口）' },
  { method: 'GET', path: '/api/code-values', kind: 'roles', allow: STAFF_R, note: '受控词表（登录页/表单用）' },
  { method: 'GET', path: '/api/dashboard/stats', kind: 'roles', allow: STAFF_R, note: '仪表盘统计' },

  // ---- 用户管理 ----
  { method: 'GET', path: '/api/user-types', kind: 'roles', allow: STAFF, note: '用户类型字典（用户管理页）' },
  { method: 'GET', path: '/api/users', kind: 'roles', allow: ADMIN, note: '用户列表（handler 限 admin）' },
  { method: 'POST', path: '/api/users', kind: 'roles', allow: ADMIN, note: '用户创建（handler 限 admin）' },
  { method: 'PUT', path: '/api/users/:id', kind: 'roles', allow: ADMIN, note: '用户修改（handler 限 admin）' },
  { method: 'POST', path: '/api/users/:id/reset-password', kind: 'roles', allow: ADMIN, note: '重置密码（handler 限 admin）' },
  { method: 'DELETE', path: '/api/users/:id', kind: 'roles', allow: ADMIN, note: '用户删除（handler 限 admin）' },

  // ---- 上传附件 ----
  { method: 'POST', path: '/api/uploads', kind: 'roles', allow: APPLICANT, externalOk: true, note: '上传附件（扩展名白名单；外部申请者需附材料）' },
  { method: 'GET', path: '/api/uploads', kind: 'roles', allow: ALL, note: '附件元数据读取' },
  { method: 'GET', path: '/api/uploads/file/:storedName', kind: 'roles', allow: ALL, note: '附件下载（v2.19 红线 4：鉴权 + nosniff；原 /uploads 静态托管已关闭）' },
  { method: 'DELETE', path: '/api/uploads/:id', kind: 'roles', allow: APPLICANT, externalOk: true, note: '删除附件（handler 限本人或 admin）' },

  // ---- 工单 ----
  { method: 'GET', path: '/api/workorders', kind: 'roles', allow: STAFF_R, note: '工单列表（handler 对 external 405/按可见性过滤）' },
  { method: 'GET', path: '/api/workorders/:id', kind: 'roles', allow: STAFF_R, note: '工单详情（handler canView/isAssignee）' },
  { method: 'GET', path: '/api/workorders/:id/daily-reports', kind: 'roles', allow: STAFF_R, note: '工单日报' },
  { method: 'POST', path: '/api/workorders', kind: 'roles', allow: ADMIN, note: '工单创建（handler 限 admin）' },
  { method: 'POST', path: '/api/workorders/parse-accessions', kind: 'roles', allow: ADMIN, note: '解析种质清单（handler 限 admin）' },
  { method: 'PUT', path: '/api/workorders/:id', kind: 'roles', allow: ADMIN, note: '工单修改（handler 限 admin）' },
  { method: 'DELETE', path: '/api/workorders/:id', kind: 'roles', allow: ADMIN, note: '工单删除（handler 限 admin）' },
  { method: 'POST', path: '/api/workorders/:id/status', kind: 'roles', allow: STAFF, note: '工单状态流转（v2.19 收口：监管方只读）' },
  { method: 'POST', path: '/api/workorders/:id/feedback', kind: 'roles', allow: STAFF, note: '工单反馈（handler readOnlyGuard+assignee）' },
  { method: 'POST', path: '/api/workorders/:id/daily-report', kind: 'roles', allow: STAFF, note: '工单日报提交（handler readOnlyGuard+assignee）' },
  { method: 'PUT', path: '/api/workorders/:id/progress', kind: 'roles', allow: STAFF, note: '工单进度（handler readOnlyGuard+assignee）' },
  { method: 'PUT', path: '/api/workorders/:id/progress-mode', kind: 'roles', allow: STAFF, note: '进度模式（handler readOnlyGuard+assignee）' },
  { method: 'GET', path: '/api/todos', kind: 'roles', allow: STAFF_R, note: '待办列表' },
  { method: 'POST', path: '/api/todos', kind: 'roles', allow: STAFF, note: '待办创建（handler readOnlyGuard）' },
  { method: 'PUT', path: '/api/todos/:id', kind: 'roles', allow: STAFF, note: '待办修改（handler readOnlyGuard）' },
  { method: 'DELETE', path: '/api/todos/:id', kind: 'roles', allow: STAFF, note: '待办删除（handler readOnlyGuard）' },
  { method: 'GET', path: '/api/workbench', kind: 'roles', allow: STAFF_R, note: '工作台聚合（handler 按角色裁剪）' },

  // ---- 静态资源 / WebSocket（非 /api 前缀；守卫不拦截，登记仅为双向比对完整） ----
  { method: 'GET', path: '/ws/print-agent', kind: 'token', optional: true, note: '打印代理 WebSocket（握手时 checkPrintAgentToken 校验）' },
  { method: 'GET', path: '/*', kind: 'public', optional: true, note: 'client/dist 静态与 SPA fallback' },
];

// ---- 解析与守卫 ----

function pathToRegExp(p) {
  const src = p
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${src}$`);
}

const EXACT = new Map();
const PATTERNS = [];
for (const p of ROUTE_POLICIES) {
  if (p.path.includes('/:')) PATTERNS.push({ ...p, re: pathToRegExp(p.path) });
  else EXACT.set(`${p.method} ${p.path}`, p);
}

// HEAD 按 GET 解析（Fastify exposeHeadRoutes 自动生成的 HEAD 路由）。
export function matchPolicy(method, url) {
  const m = method === 'HEAD' ? 'GET' : method;
  const bare = String(url || '').split('?')[0];
  const hit = EXACT.get(`${m} ${bare}`);
  if (hit) return hit;
  for (const p of PATTERNS) {
    if (p.method === m && p.re.test(bare)) return p;
  }
  return null;
}

export function effectiveIdentity(user) {
  if (!user) return null;
  if (user.role === 'admin') return 'admin';
  return IDENTITIES.includes(user.user_type) ? user.user_type : 'operator';
}

// 全局 onRequest 守卫：只接管 /api/ 前缀；非登记路由 fail-closed（500），
// 让「新路由忘登记」在开发期立刻暴露，而不是静默裸奔。
export async function policyGuard(request, reply) {
  if (request.method === 'OPTIONS') return;
  const url = String(request.url || '').split('?')[0];
  if (!url.startsWith('/api/')) return;
  const policy = matchPolicy(request.method, url);
  if (!policy) {
    request.log.error({ method: request.method, url }, 'ROUTE_POLICY_MISSING');
    return reply.status(500).send({ error: 'ROUTE_POLICY_MISSING', message: '该接口未登记权限策略，已按 fail-closed 拒绝' });
  }
  if (policy.kind === 'public' || policy.kind === 'token') return;
  if (!request.user) await authMiddleware(request, reply);
  if (!request.user) return; // authMiddleware 已回复 401
  const identity = effectiveIdentity(request.user);
  if (!policy.allow.includes(identity)) {
    return reply.status(403).send({ error: '当前角色无权执行此操作' });
  }
}
