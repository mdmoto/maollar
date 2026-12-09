import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";

// maollar.com 官网：纯静态页，语言文件和图片放在 public/
export default defineConfig({
  plugins: [securityHeaders("home")],
  server: { port: 5178 },
  preview: { port: 4178 },
});
