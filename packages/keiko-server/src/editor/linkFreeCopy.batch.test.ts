import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { copyWithoutLinks } from "./linkFreeCopy.js";

const held = vi.hoisted(() => ({
  release: (): void => undefined,
  started: (): void => undefined,
}));

// `slow` waits for the test and `broken` fails at once, in the same batch.
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    copyFile: async (...args: Parameters<typeof real.copyFile>): Promise<void> => {
      if (String(args[0]).endsWith("broken")) throw new Error("broken entry");
      if (String(args[0]).endsWith("slow")) {
        await new Promise<void>((resolve) => {
          held.release = resolve;
          held.started();
        });
      }
      await real.copyFile(...args);
    },
  };
});

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), "keiko-copy-batch-")));
  folders.push(made);
  return made;
}

// #4885: the caller removes the copy when it fails; an entry still under way would make it again.
it("fails only once every entry of the batch has ended", async () => {
  const source = folder();
  writeFileSync(join(source, "broken"), "x");
  writeFileSync(join(source, "slow"), "x");
  const started = new Promise<void>((resolve) => {
    held.started = resolve;
  });
  let ended = false;
  const copy = copyWithoutLinks(source, folder(), () => false).finally(() => {
    ended = true;
  });
  const outcome = expect(copy).rejects.toThrow("broken entry");
  await started;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(ended).toBe(false);
  held.release();
  await outcome;
});
