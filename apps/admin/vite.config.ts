import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";

export default defineConfig({
  plugins: [react(), securityHeaders("admin")],
  // logo 和图标来自品牌包，三端共用
  publicDir: "../../packages/brand/assets",
  server: { port: 5175 },
  preview: { port: 4175 },
});
