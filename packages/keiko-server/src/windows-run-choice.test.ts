import { expect, it } from "vitest";
import { API_ROUTES } from "./routes.js";

// Old clients cannot read or set an isolation policy, even for an already registered repository.
it.each(["GET", "PUT"])("retires the %s Windows project preference", (method) => {
  const pattern = "/api/coding-workbench/windows-run-choice";
  expect(API_ROUTES.some((route) => route.pattern === pattern && route.method === method)).toBe(
    false,
  );
});
