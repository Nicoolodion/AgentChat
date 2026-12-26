import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Desktop app has its own toolchain/lint config.
    "desktop-app/**",
    // Kilo config + local agent worktrees are not application source.
    ".kilo/**",
    "android-app/**",
    // Vendored browser bundles used by the sandbox PDF pipeline.
    "docker-sandbox/app/scripts/assets/**",
  ]),
]);

export default eslintConfig;
