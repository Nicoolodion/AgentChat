import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: __dirname,
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "@native-protocol": path.resolve(__dirname, "../packages/native-protocol/src/index.ts"),
    },
  },
  server: {
    port: 1421,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
  },
});
