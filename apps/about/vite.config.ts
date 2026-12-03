import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { securityHeaders } from "../../config/security-headers";

export default defineConfig({
  plugins: [react(), securityHeaders("about")],
  publicDir: "../../packages/brand/assets",
  server: { port: 5177 },
  preview: { port: 4177 },
});
