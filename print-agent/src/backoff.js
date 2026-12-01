'use strict';
// v2.19 包 D：重连退避。1s 起指数增长，默认 30s 封顶。
function nextReconnectDelay(attempt, { base = 1000, max = 30000 } = {}) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(max, base * 2 ** n);
}

module.exports = { nextReconnectDelay };
