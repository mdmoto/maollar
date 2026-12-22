/**
 * 让买家端可以"安装到主屏幕"（安卓 Chrome、Edge、三星浏览器；iOS 用描述文件或 Safari 的"添加到主屏幕"）。
 * 构建时生成 manifest.webmanifest 和 sw.js。
 * sw.js 不缓存任何页面、图片或数据，所有请求照常走网络，只在断网时给一个提示页，避免用户看到旧版本。
 */
type Plugin = {
  name: string;
  apply: "build";
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): unknown }): void;
};

const manifest = {
  name: "MaoMall 猫楽商城",
  short_name: "MaoMall",
  description: "Factory-direct goods from China at zero platform profit. Every price shows its working.",
  id: "/",
  start_url: "/",
  scope: "/",
  display: "standalone",
  orientation: "portrait",
  background_color: "#f4f4f2",
  theme_color: "#f4f4f2",
  icons: [
    { src: "/logo-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/logo-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
};

const offline = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MaoMall</title></head><body style="font-family:system-ui,sans-serif;background:#f4f4f2;color:#222;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center">
<div><p style="font-size:20px;margin:0 0 8px">No connection</p><p style="margin:0 0 20px;color:#666">ไม่มีการเชื่อมต่อ · لا يوجد اتصال</p>
<button onclick="location.reload()" style="font:inherit;padding:10px 20px;border-radius:8px;border:1px solid #222;background:#fff">Retry</button></div></body></html>`;

const sw = `// MaoMall：只用于"安装到主屏幕"和断网提示，不缓存任何内容
const OFFLINE = ${JSON.stringify(offline)};
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { "content-type": "text/html; charset=utf-8" } })));
});
`;

export function pwa(): Plugin {
  return {
    name: "maollar-pwa",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: JSON.stringify(manifest, null, 2) });
      this.emitFile({ type: "asset", fileName: "sw.js", source: sw });
    },
  };
}
