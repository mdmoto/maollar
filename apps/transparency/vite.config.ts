import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  publicDir: "../../packages/brand/assets",
  server: { port: 5176 },
  preview: { port: 4176 },
});
