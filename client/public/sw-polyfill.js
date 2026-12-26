// Android 8.0（API 26）模拟器/设备系统 WebView 为 Chromium 69：
// 支持 Service Worker 但缺少 Promise.allSettled（Chrome 76+）。
// Workbox 7 运行时的 doneWaiting() 直接调用 Promise.allSettled，缺失时会导致 SW 生命周期异常，
// 故在 Workbox 脚本加载前通过 importScripts 补齐（仅使用 Chromium 69 已支持的 ES2018 运行时能力）。
if (typeof Promise.allSettled !== 'function') {
  Promise.allSettled = function (iterable) {
    var items = Array.from(iterable);
    return Promise.all(items.map(function (item) {
      return Promise.resolve(item).then(
        function (value) { return { status: 'fulfilled', value: value }; },
        function (reason) { return { status: 'rejected', reason: reason }; }
      );
    }));
  };
}
