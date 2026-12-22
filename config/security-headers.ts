
/**
 * 前端的安全响应头（上线前安全检查，2026-12-03）。
 * 构建时在 dist 里生成 Cloudflare 的 `_headers` 文件，每个前端一份，只放它真正用到的来源。
 * 重点是内容安全策略（CSP）：脚本只能来自本站，阻止被注入的脚本偷走登录令牌（令牌存在 localStorage）。
 * 接口地址取构建时的 VITE_API_BASE。
 */
type App = "web" | "supplier" | "admin" | "transparency" | "about" | "home";

function csp(app: App, api: string) {
  const google = "https://accounts.google.com/gsi/";
  const d: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'"],
    // React 的 style 属性需要 'unsafe-inline'（只影响样式，不影响脚本）
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", api],
    "media-src": ["'self'", "blob:", api],
    // 字体的小子集被 Vite 内联成 data:
    "font-src": ["'self'", "data:"],
    "connect-src": ["'self'", api],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  if (app === "web") {
    // Google、Apple 登录
    d["script-src"]!.push(`${google}client`, "https://appleid.cdn-apple.com");
    d["style-src"]!.push(`${google}style`);
    d["connect-src"]!.push(google);
    d["frame-src"] = [google, "https://appleid.apple.com"];
  }
  if (app === "transparency") {
    // 在浏览器里直接问 Solana 节点核对锚定
    d["connect-src"]!.push("https://api.devnet.solana.com");
  }
  return Object.entries(d)
    .map(([k, v]) => `${k} ${[...new Set(v)].join(" ")}`)
    .join("; ");
}

/** 与 Vite 插件接口兼容的最小类型（config/ 不依赖 vite 包） */
type HeadersPlugin = {
  name: string;
  apply: "build";
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): unknown }): void;
};

export function securityHeaders(app: App): HeadersPlugin {
  return {
    name: "maollar-security-headers",
    apply: "build",
    generateBundle() {
      const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
      const api = env.VITE_API_BASE ?? "http://localhost:8787";
      const lines = [
        "/*",
        `  Content-Security-Policy: ${csp(app, api)}`,
        "  X-Content-Type-Options: nosniff",
        "  X-Frame-Options: DENY",
        // 冻结链接带令牌：跨站只发送来源，不发送完整地址
        `  Referrer-Policy: ${app === "transparency" || app === "about" || app === "home" ? "no-referrer" : "strict-origin-when-cross-origin"}`,
        "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()",
        "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
        "  Cross-Origin-Opener-Policy: same-origin-allow-popups",
      ];
      if (app === "web") {
        // iOS 描述文件（见 apps/web/pwa.ts）：必须用这个类型，Safari 才会当作描述文件安装
        lines.push("", "/maollar.mobileconfig", "  Content-Type: application/x-apple-aspen-config", '  Content-Disposition: attachment; filename="maollar.mobileconfig"');
      }
      this.emitFile({ type: "asset", fileName: "_headers", source: `${lines.join("\n")}\n` });
    },
  };
}
