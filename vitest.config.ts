import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);
const esbuildDirectory = require.resolve("esbuild/package.json").replace(/[\\/][^\\/]+$/, "");

export default defineConfig({
  esbuild: { tsconfigRaw: { compilerOptions: { target: "es2022", strict: true } } },
  resolve: { alias: { esbuild: `${esbuildDirectory}/lib/main.js` } },
  test: {
    include: ["tests/**/*.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
  },
});
