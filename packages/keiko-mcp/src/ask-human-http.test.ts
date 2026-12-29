import { expect, it } from "vitest";
import { checkAskHumanBearer, checkAskHumanLoopback } from "./ask-human-http.js";

it("accepts the canonical Host and Origin produced by an HTTP client on the default port", () => {
  const { host, origin } = new URL("http://127.0.0.1:80/mcp");
  expect(
    checkAskHumanLoopback(["127.0.0.1:80"], ["http://127.0.0.1:80"], 80, true),
  ).toBeUndefined();
  expect(checkAskHumanLoopback([host], [origin], 80, true)).toBeUndefined();
  expect(checkAskHumanLoopback(["example.invalid"], [origin], 80, true)).toBe("foreign-host");
  expect(checkAskHumanLoopback([host], [], 80, true)).toBe("foreign-origin");
  expect(checkAskHumanLoopback([host], ["http://127.0.0.1:81"], 80, true)).toBe("foreign-origin");
  expect(checkAskHumanLoopback([host, host], [origin], 80, true)).toBe("foreign-host");
});

it("requires exactly one matching bearer, even when an incorrect bearer has the same length", () => {
  const expected = "fixture-authorized";
  const header = `Bearer ${expected}`;
  expect(checkAskHumanBearer([header], expected)).toBe(true);
  expect(checkAskHumanBearer(["Bearer fixture-authorizez"], expected)).toBe(false);
  expect(checkAskHumanBearer(["Bearer fixture"], expected)).toBe(false);
  expect(checkAskHumanBearer([header, header], expected)).toBe(false);
});
