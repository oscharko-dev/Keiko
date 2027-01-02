import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chatDataFolderDenial } from "./launch-directory.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-chat-folder-")));
// A home folder that holds the Windows scratch folder, as every Windows profile does.
const home = join(root, "home");
const scratch = join(home, "AppData", "Local", "Koc");
const data = join(root, "data");
mkdirSync(scratch, { recursive: true });
mkdirSync(data);

vi.mock("./keiko-data-folders.js", async (original) => ({
  ...(await original()),
  keikoDataFolders: (): string[] => [data, scratch],
  windowsScratchFolders: (): string[] => [scratch],
}));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("which folders can keep a Chat", () => {
  it("keeps a Chat in a folder that only holds the Windows scratch folder", async () => {
    await expect(chatDataFolderDenial(home)).resolves.toBeUndefined();
  });

  it.each([
    ["the scratch folder", scratch],
    ["a folder inside it", join(scratch, "run")],
    ["Keiko's data folder", data],
    ["a folder holding the data folder", root],
  ])("refuses %s", async (_name, folder) => {
    await expect(chatDataFolderDenial(folder)).resolves.toBe("keiko-data-folder");
  });
});
