import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";

export default defineConfig({
  plugins: [react(), securityHeaders("transparency")],
  publicDir: "../../packages/brand/assets",
  server: { port: 5176 },
  preview: { port: 4176 },
});
