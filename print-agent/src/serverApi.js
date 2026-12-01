'use strict';
// v2.19 包 D：打印状态回写（原生 fetch，替代未安装的 node-fetch）。
// /api/print/update 是代理专用通道：配置 print.agent_token 后必须带 Bearer。
function createServerApi({ serverUrl, token = '', fetchImpl, timeoutMs = 10000 } = {}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  const base = String(serverUrl || '').replace(/\/+$/, '');

  async function updateJob({ jobId, status, error = null }) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchFn(`${base}/api/print/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jobId, status, error }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    return { ok: !!res.ok, status: res.status };
  }

  return { updateJob };
}

module.exports = { createServerApi };
