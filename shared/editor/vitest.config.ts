import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["shared/editor/**/*.test.ts"], environment: "node" } });
