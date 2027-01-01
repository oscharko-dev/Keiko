import { expect, it } from "vitest";
import {
  assertWindowRenderRegistryComplete,
  missingWindowRenderTypes,
} from "./windows/WindowsRegistry";
import "./KeikoDesktop";

it("loads window renderers with the first frame, even when it restores a saved window", async () => {
  expect(missingWindowRenderTypes().length).toBeGreaterThan(0);
  await import("./windows/WindowFrame");
  expect(assertWindowRenderRegistryComplete).not.toThrow();
});
