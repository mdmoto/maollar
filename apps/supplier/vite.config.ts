import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";

export default defineConfig({
  plugins: [react(), securityHeaders("supplier")],
  // logo 和图标来自品牌包，两端共用
  publicDir: "../../packages/brand/assets",
  server: { port: 5173 },
  preview: { port: 4173 },
});
