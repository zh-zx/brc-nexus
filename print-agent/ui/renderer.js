'use strict';
// v2.19 包 D：主窗口渲染脚本（sandbox，无 Node 能力）。
// 所有文本一律 textContent 写入，杜绝旧版 innerHTML 字符串拼接。
(function () {
  const $ = (id) => document.getElementById(id);

  window.printAgent.onStatus(({ text, color } = {}) => {
    const el = $('status');
    if (!el) return;
    el.textContent = `● ${text}`;
    el.style.color = color || '#666';
  });

  window.printAgent.onPrinters((names) => {
    const box = $('printers');
    if (!box) return;
    box.textContent = '';
    if (!Array.isArray(names) || names.length === 0) {
      box.textContent = '未检测到打印机';
      return;
    }
    for (const name of names) {
      const row = document.createElement('div');
      row.textContent = name;
      box.appendChild(row);
    }
  });

  window.printAgent.onLog((line) => {
    const box = $('log');
    if (!box) return;
    const row = document.createElement('div');
    row.textContent = String(line);
    box.appendChild(row);
    while (box.childNodes.length > 200) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  });

  window.printAgent.onConfig((cfg) => {
    const server = $('server');
    const token = $('token');
    if (server && cfg) server.textContent = cfg.serverUrl || '—';
    if (token && cfg) {
      token.textContent = cfg.tokenConfigured
        ? `已配置（来源：${cfg.tokenSource === 'env' ? '环境变量' : '配置文件'}）`
        : '未配置（服务器未设置 print.agent_token 时仍可用）';
    }
  });
})();
