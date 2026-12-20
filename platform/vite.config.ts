import { defineConfig } from "vite";
export default defineConfig({
  root: "ui",
  build: { outDir: "../dist/ui", emptyOutDir: true },
  server: { port: 5173 },
});
