'use strict';
// v2.19 包 D：print-agent 加固版主进程。
// 安全基线：两个 BrowserWindow 均 nodeIntegration:false / contextIsolation:true / sandbox:true；
// UI 更新改走 preload(contextBridge) + IPC，不再使用 executeJavaScript 拼接；
// 打印窗口额外 javascript:false（服务端下发的标签 HTML 为纯静态，无需执行任何脚本）。
// 链路加固：WS 握手带 token、30s 心跳、指数退避重连、打印任务串行队列、原生 fetch 回写状态。
const { app, BrowserWindow } = require('electron');
const path = require('path');
const WebSocket = require('ws');
const { loadConfig } = require('./src/config');
const { nextReconnectDelay } = require('./src/backoff');
const { createSerialQueue } = require('./src/queue');
const { createServerApi } = require('./src/serverApi');

app.disableHardwareAcceleration();

const config = loadConfig({
  env: process.env,
  files: [
    process.env.BRC_AGENT_CONFIG,
    path.join(app.getPath('userData'), 'config.json'),
    path.join(__dirname, 'config.json'),
  ].filter(Boolean),
});

const SERVER_URL = config.serverUrl;
const WS_URL = config.wsUrl;
const HEADLESS = process.env.BRC_AGENT_HEADLESS === '1';
const HEARTBEAT_INTERVAL_MS = 30000;
const RENDER_SETTLE_MS = 800; // 保留 v2.0 的渲染沉淀：等远程字体 / 条码图片加载完再打印
const PRINT_TIMEOUT_MS = 30000;

const serverApi = createServerApi({ serverUrl: SERVER_URL, token: config.token });

let mainWindow = null;
let printWorker = null;
let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let heartbeatTimer = null;
let shuttingDown = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- UI 通道（preload 白名单事件） ----------

function sendToUi(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send(channel, payload); } catch { /* 窗口销毁竞态，忽略 */ }
}

function log(msg) {
  const timestamp = new Date().toLocaleTimeString();
  const line = `[${timestamp}] ${msg}`;
  console.log(line);
  sendToUi('agent:log', line);
}

function setStatus(text, color) {
  sendToUi('agent:status', { text, color });
}

function setPrinters(names) {
  sendToUi('agent:printers', names);
}

// ---------- 打印链路 ----------

function createPrintWorker() {
  if (printWorker && !printWorker.isDestroyed()) return;
  printWorker = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: false, // 标签 HTML 为纯静态内容，禁止执行任何脚本
    },
  });
  printWorker.on('closed', () => { printWorker = null; });
}

async function notifyJobUpdate(jobId, result) {
  if (!jobId) return;
  try {
    const res = await serverApi.updateJob({
      jobId,
      status: result.success ? 'completed' : 'error',
      error: result.success ? null : (result.error || 'Unknown error'),
    });
    if (res.ok) {
      log(`状态回写成功 jobId=${jobId}`);
    } else {
      const hint = res.status === 401 ? '（服务器要求代理令牌，请检查 BRC_AGENT_TOKEN / config.json）' : '';
      log(`状态回写失败 jobId=${jobId} HTTP ${res.status}${hint}`);
    }
  } catch (e) {
    log(`状态回写异常 jobId=${jobId}: ${e.message}`);
  }
}

async function handlePrintJob(job) {
  const { jobId, templateId, printerName, copies = 1 } = job;
  const items = Array.isArray(job.items) ? job.items : [];
  let result = { success: false, error: 'Unknown error' };

  try {
    createPrintWorker();
    if (!printWorker || printWorker.isDestroyed()) {
      createPrintWorker();
    }

    // 优先使用设计器生成的 WYSIWYG 标签 HTML，否则回退到内置文本样式
    const printHtml = (job.labelsHtml && job.labelsHtml.trim())
      ? job.labelsHtml
      : await buildPrintHtml(items, templateId, job);

    await printWorker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printHtml)}`);

    // Wait for DOM to render
    await sleep(RENDER_SETTLE_MS);

    const printSettings = {
      silent: true,
      printBackground: true,
      deviceName: printerName || undefined,
      copies: Math.max(1, parseInt(copies, 10) || 1),
      color: false,
      scaleFactor: 100,
    };

    log(`正在打印 ${items.length} 张标签 → ${printerName || '默认打印机'}（jobId=${jobId || 'N/A'}）`);

    result = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        resolve({ success: false, error: 'Print timeout (30s)' });
      }, PRINT_TIMEOUT_MS);

      printWorker.webContents.print(printSettings, (success, errorType) => {
        clearTimeout(timeout);
        resolve(success ? { success: true } : { success: false, error: errorType });
      });
    });

    if (result.success) {
      log(`打印任务 ${jobId || ''} 完成`);
    } else {
      log(`打印任务 ${jobId || ''} 失败：${result.error}`);
    }
  } catch (e) {
    result = { success: false, error: e.message };
    log(`打印异常 jobId=${jobId || ''}: ${e.message}`);
    if (printWorker && !printWorker.isDestroyed()) printWorker.destroy();
    printWorker = null;
  }

  // 成功与失败都回写，避免 print_job 永久悬挂在 pending（旧版异常路径不回写）
  await notifyJobUpdate(jobId, result);

  // Cleanup
  if (printWorker && !printWorker.isDestroyed() && !shuttingDown) {
    try { await printWorker.loadURL('about:blank'); } catch { /* 忽略清理失败 */ }
  }
}

const printQueue = createSerialQueue(handlePrintJob, (err, job) => {
  log(`打印队列异常 jobId=${job && job.jobId ? job.jobId : 'N/A'}: ${err.message}`);
});

async function buildPrintHtml(items, templateId, job) {
  // Build inline label HTML for printing
  const { operator = '', medium = '', copies = 1 } = job;

  // Since we can't render React on the print agent,
  // we request the server to generate label HTML
  // For now, use a simple fallback: text-based labels
  const labels = [];
  for (const item of items) {
    const count = parseInt(copies) || 1;
    for (let c = 0; c < count; c++) {
      labels.push(`
        <div style="page-break-after:always;padding:10mm;font-family:Arial,sans-serif;">
          <div style="font-size:24pt;font-weight:bold;">${item.cccapNo || item.id || ''}</div>
          <div style="font-size:14pt;margin-top:4pt;">${item.name || ''}</div>
          <div style="font-size:10pt;margin-top:8pt;color:#666;">${operator} | ${new Date().toLocaleDateString()}</div>
          <div style="margin-top:12pt;">
            <svg width="80" height="80" viewBox="0 0 80 80">
              <rect width="80" height="80" fill="white" stroke="black" stroke-width="0.5"/>
              ${generateQRPath(item.cccapNo || item.id || '', 80)}
            </svg>
          </div>
        </div>
      `);
    }
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; size: ${job.width || 50}mm ${job.height || 30}mm; }
    body { margin: 0; padding: 0; }
    * { box-sizing: border-box; color: #000; }
  </style></head><body>${labels.join('')}</body></html>`;
}

function generateQRPath(text, size) {
  // Simplified QR-like pattern - in production use the server-generated label HTML
  return '';
}

// ---------- WebSocket ----------

function startHeartbeat(socket) {
  stopHeartbeat();
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  heartbeatTimer = setInterval(() => {
    if (socket.isAlive === false) {
      log('心跳超时，主动断开并重连');
      try { socket.terminate(); } catch { /* 忽略 */ }
      return;
    }
    socket.isAlive = false;
    try { socket.ping(); } catch { /* 忽略 */ }
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = nextReconnectDelay(reconnectAttempt);
  reconnectAttempt += 1;
  log(`${Math.round(delay / 1000)} 秒后重连（第 ${reconnectAttempt} 次）`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function connectWebSocket() {
  if (shuttingDown) return;
  if (ws) {
    try { ws.removeAllListeners(); ws.terminate(); } catch { /* 忽略 */ }
    ws = null;
  }

  log(`正在连接 BRC 服务器 ${SERVER_URL} ...`);
  setStatus('CONNECTING...', '#666');

  let socket;
  try {
    socket = new WebSocket(WS_URL, { handshakeTimeout: 10000 });
  } catch (e) {
    log(`连接失败：${e.message}`);
    setStatus('DISCONNECTED', '#c62828');
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.on('open', () => {
    log('已连接 BRC 服务器');
    setStatus('CONNECTED', '#2e7d32');
    startHeartbeat(socket);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.getPrintersAsync().then((printers) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const printerNames = printers.map((p) => p.name);
        log(`可用打印机：${printerNames.join(', ') || '无'}`);
        setPrinters(printerNames);
        socket.send(JSON.stringify({ type: 'register', printers: printerNames }));
      }).catch((e) => log(`获取打印机列表失败：${e.message}`));
    }
  });

  socket.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      log('收到无法解析的服务器消息');
      return;
    }
    // 服务端确认注册 = 握手鉴权通过。只有这时才清零退避；否则 4001 每秒重试永远不升级。
    if (msg.type === 'registered') {
      reconnectAttempt = 0;
      log('打印代理注册成功');
      return;
    }
    log(`收到：${msg.type} jobId=${msg.jobId || 'N/A'}（队列待处理 ${printQueue.pending}）`);
    if (msg.type === 'print') {
      printQueue.push(msg);
    }
  });

  socket.on('close', (code) => {
    stopHeartbeat();
    if (shuttingDown) return;
    if (code === 4001) {
      log('服务器拒绝连接：打印代理令牌无效或缺失。请在服务器设置 print.agent_token，并在代理端配置 BRC_AGENT_TOKEN 或 config.json 的 token 后重启代理。');
      setStatus('UNAUTHORIZED', '#c62828');
    } else {
      log(`连接已断开（code=${code}）`);
      setStatus('RECONNECTING...', 'orange');
    }
    scheduleReconnect();
  });

  socket.on('error', (err) => {
    log(`WebSocket 错误：${err.message}`);
    try { socket.close(); } catch { /* 忽略 */ }
  });
}

// ---------- 窗口与生命周期 ----------

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 480,
    height: 640,
    icon: path.join(__dirname, '../client/public/favicon.svg'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    show: !HEADLESS,
    autoHideMenuBar: true,
    title: 'BRC Print Agent v2',
  });

  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    sendToUi('agent:config', {
      serverUrl: SERVER_URL,
      tokenConfigured: config.tokenConfigured,
      tokenSource: config.tokenSource,
    });
    setStatus('CONNECTING...', '#666');
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  stopHeartbeat();
  if (ws) {
    try { ws.removeAllListeners(); ws.terminate(); } catch { /* 忽略 */ }
    ws = null;
  }
  if (printWorker && !printWorker.isDestroyed()) printWorker.destroy();
}

app.whenReady().then(() => {
  log(config.tokenConfigured
    ? `代理令牌：已配置（来源：${config.tokenSource}${config.configFile ? `，文件：${config.configFile}` : ''}）`
    : '代理令牌：未配置（服务器未设置 print.agent_token 时仍可用）');
  createMainWindow();
  // Give the window a moment to render, then connect（headless 模式无需等待窗口）
  setTimeout(connectWebSocket, HEADLESS ? 300 : 1000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  shutdown();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', shutdown);
