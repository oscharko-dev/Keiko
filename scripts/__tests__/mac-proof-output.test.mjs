import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { requireOutsideCheckout } from "../run-mac-proof.mjs";

// A case-preserving filesystem can return the caller's spelling from realpath.
// Model the second name with a directory alias so Linux exercises the same check.
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal()),
  realpathSync: (path) => path,
}));

it("recognises the checkout by directory identity through another spelling", ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mac-output-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "Keiko");
  const alias = join(root, "alias");
  const outside = join(root, "Keiko-other");
  mkdirSync(join(checkout, "evidence"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(checkout, alias, "junction");
  expect(() => requireOutsideCheckout(checkout, join(alias, "evidence"))).toThrow(
    "--out lies outside the checkout",
  );
  expect(() => requireOutsideCheckout(checkout, checkout)).toThrow("--out lies outside");
  expect(() => requireOutsideCheckout(checkout, outside)).not.toThrow();
});
