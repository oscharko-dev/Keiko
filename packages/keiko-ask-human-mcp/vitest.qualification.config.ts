import { defineConfig } from "vitest/config";
import repository from "../../vitest.config.js";

// The standalone process boundary is qualified separately from socket-free unit tests.
export default defineConfig({
  test: { ...repository.test, include: ["qualification/**/*.test.ts"] },
});
