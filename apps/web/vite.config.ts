import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";
import { pwa } from "./pwa";

export default defineConfig({
  plugins: [react(), securityHeaders("web"), pwa()],
  // logo 和图标来自品牌包，两端共用
  publicDir: "../../packages/brand/assets",
  server: { port: 5174 },
  preview: { port: 4174 },
});
