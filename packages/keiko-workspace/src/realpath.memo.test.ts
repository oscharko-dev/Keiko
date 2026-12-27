import { afterEach, describe, expect, it } from "vitest";
import { realRootIsDeniedViaSymlink } from "./realpath.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform");
function onPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...platform, value });
}
afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
});

// The classification of a root is kept per platform: a backslash is a separator on Windows and an
// ordinary name character elsewhere, so an answer computed for one must never serve the other.
// A real Windows host is left out: `node:path` stays win32 there, whatever `process.platform` says,
// so the other platform's answer cannot be produced.
describe.skipIf(process.platform === "win32")("root classification memo", () => {
  it.each([["win32", "linux"] as const, ["linux", "win32"] as const])(
    "answers for %s and then for %s",
    (first, second) => {
      const verdict = (value: NodeJS.Platform): boolean => {
        onPlatform(value);
        return realRootIsDeniedViaSymlink(`/${first}\\.aws`, `/${first}/.aws`);
      };
      expect(verdict(first)).toBe(first !== "win32");
      expect(verdict(second)).toBe(second !== "win32");
    },
  );
});
