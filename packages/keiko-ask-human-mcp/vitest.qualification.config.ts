import { defineConfig } from "vitest/config";
import repository from "../../vitest.config.js";

// The process boundary needs the built executable, so it runs apart from the package tests.
export default defineConfig({
  test: { ...repository.test, include: ["qualification/**/*.test.ts"] },
});
