'use strict';
// v2.19 包 D：print-agent 配置解析。
// 优先级：环境变量 > 配置文件（第一个存在的文件）> 默认值。
// 不在本模块依赖 Electron，便于 node:test 直接覆盖。
const fs = require('fs');

const DEFAULT_SERVER_URL = 'http://localhost:7800';

function readConfigFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function asTrimmedString(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function loadConfig({ env = process.env, files = [] } = {}) {
  let fileCfg = {};
  let fileUsed = '';
  for (const file of files) {
    if (!file || !fs.existsSync(file)) continue;
    fileCfg = readConfigFile(file);
    fileUsed = file;
    break; // 第一个存在的配置文件生效
  }

  const envServer = asTrimmedString(env.BRC_SERVER_URL);
  const envToken = asTrimmedString(env.BRC_AGENT_TOKEN);
  const fileServer = asTrimmedString(fileCfg.serverUrl);
  const fileToken = typeof fileCfg.token === 'string' ? fileCfg.token : '';

  const serverUrl = (envServer || fileServer || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const token = envToken || fileToken;
  const tokenSource = envToken ? 'env' : (fileToken ? 'file' : 'none');

  return {
    serverUrl,
    token,
    tokenConfigured: !!String(token).trim(),
    tokenSource,
    configFile: fileUsed,
    wsUrl: buildWsUrl(serverUrl, token),
  };
}

function buildWsUrl(serverUrl, token) {
  const base = String(serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, '').replace(/^http/, 'ws');
  const url = `${base}/ws/print-agent`;
  const t = String(token || '');
  return t ? `${url}?token=${encodeURIComponent(t)}` : url;
}

module.exports = { DEFAULT_SERVER_URL, loadConfig, buildWsUrl };
