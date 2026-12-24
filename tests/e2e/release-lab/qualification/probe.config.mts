import { defineConfig } from "@playwright/test";

// Only the qualification harness loads this fault-injection pair.
export default defineConfig({
  testMatch: "selection.probe.mts",
  projects: [{ name: "instrument" }],
  retries: 0,
  workers: 1,
});
