'use strict';
// v2.19 包 D：串行打印队列。
// 打印任务必须逐张执行（同一隐藏窗口复用），任何并发都会互相覆盖渲染内容。
// onError 捕获单任务异常，队列继续处理后续任务。
function createSerialQueue(processor, onError) {
  let tail = Promise.resolve();
  let pending = 0;

  function push(job) {
    pending += 1;
    tail = tail
      .then(() => processor(job))
      .catch((err) => {
        if (typeof onError === 'function') {
          try { onError(err, job); } catch { /* 忽略 onError 自身的异常 */ }
        }
      })
      .finally(() => { pending -= 1; });
    return tail;
  }

  function onIdle() {
    return tail;
  }

  return {
    push,
    onIdle,
    get pending() { return pending; },
  };
}

module.exports = { createSerialQueue };
