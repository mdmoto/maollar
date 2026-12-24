/*
 * 部署切换的几秒里，旧页面可能引用已被替换的脚本或样式（请求拿到的是 HTML），页面会白屏或没有样式（docs/07 B75）。
 * 发现自家 /assets/ 下的文件加载失败时自动刷新一次；30 秒内只刷新一次，避免真出问题时反复刷新。
 * 单独一个文件、不进打包：入口脚本本身加载失败时它也得能运行。
 */
(function () {
  var KEY = "maollar.assetReload";
  function reloadOnce() {
    try {
      var last = Number(sessionStorage.getItem(KEY) || 0);
      if (Date.now() - last < 30000) return;
      sessionStorage.setItem(KEY, String(Date.now()));
    } catch (e) {
      return;
    }
    location.reload();
  }
  window.addEventListener(
    "error",
    function (e) {
      var t = e.target;
      if (!t || (t.tagName !== "SCRIPT" && t.tagName !== "LINK")) return;
      var url = t.src || t.href || "";
      if (url.indexOf(location.origin + "/assets/") === 0) reloadOnce();
    },
    true,
  );
  // 动态加载的页面分块失败（Vite 会派发这个事件）
  window.addEventListener("vite:preloadError", function (e) {
    e.preventDefault();
    reloadOnce();
  });
})();
