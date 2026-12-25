import { describe, expect, it } from "vitest";

import { memoryFs } from "./test-support.js";

describe("the in-memory file system of the discovery tests", () => {
  it.each([
    ["a text", "abc"],
    ["a Buffer, whose own slice is a view", Buffer.from("abc")],
  ])("hands out copies of %s, so a reader cannot change the file", async (_, content) => {
    const fs = memoryFs("/pod", [{ relativePath: "a.txt", content }]);
    const stat = fs.stat("/pod/a.txt");
    for (const read of [
      (): Promise<Uint8Array> | undefined => fs.readFileBytes?.("/pod/a.txt", 3, "allow", stat),
      (): Promise<Uint8Array> | undefined => fs.readFileRange?.("/pod/a.txt", 0, 3, "allow", stat),
    ]) {
      (await read())?.fill(0);
      expect(new TextDecoder().decode(await read())).toBe("abc");
    }
  });
});
