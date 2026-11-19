// #4214: `keiko status` states whether memory learns and recalls and which switch decided, from the
// closed health block. An absent or malformed block prints nothing instead of a guess.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { runLifecycleCli } from "./lifecycle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function status(memoryEnablement: unknown): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-status-memory-")));
  roots.push(root);
  mkdirSync(join(root, ".keiko"), { recursive: true });
  writeFileSync(join(root, ".keiko", "ui.pid"), "12345\n");
  let out = "";
  const code = await runLifecycleCli(
    "status",
    [],
    {
      out: (text) => {
        out += text;
      },
      err: () => undefined,
    },
    {},
    {
      cwd: root,
      isProcessAlive: () => true,
      fetchImpl: () =>
        Promise.resolve(
          Response.json({
            status: "ok",
            version: KEIKO_PRODUCT_VERSION,
            diagnostics: {
              readiness: "ready",
              reasons: [],
              writer: "production-file",
              lostEvents: 0,
            },
            ...(memoryEnablement === undefined ? {} : { memoryEnablement }),
          }),
        ),
    },
  );
  expect(code).toBe(0);
  return out;
}

describe("keiko status reports whether memory is on", () => {
  it("says on when both switches allow memory", async () => {
    const out = await status({
      operator: "on",
      person: "on",
      effective: "on",
      decidedBy: "none",
    });
    expect(out).toContain("Memory: on.");
  });

  it("names the operator when the central switch is off", async () => {
    const out = await status({
      operator: "off",
      person: "on",
      effective: "off",
      decidedBy: "operator",
    });
    expect(out).toContain("Memory: off (switched off by the operator, KEIKO_MEMORY=off).");
  });

  it("says an unrecognized operator value fails closed to off", async () => {
    const out = await status({
      operator: "invalid",
      person: "on",
      effective: "off",
      decidedBy: "operator",
    });
    expect(out).toContain(
      "Memory: off (KEIKO_MEMORY has an unrecognized value, so memory stays off).",
    );
  });

  it("names the person when they switched it off", async () => {
    const out = await status({
      operator: "on",
      person: "off",
      effective: "off",
      decidedBy: "person",
    });
    expect(out).toContain("Memory: off (switched off by the person).");
  });

  it("says an unreadable person setting keeps memory off", async () => {
    const out = await status({
      operator: "on",
      person: "unreadable",
      effective: "off",
      decidedBy: "person",
    });
    expect(out).toContain(
      "Memory: off (the person's memory setting could not be read, so memory stays off).",
    );
  });

  it.each([
    undefined,
    { operator: "on", person: "unreadable", effective: "on", decidedBy: "none" },
    "on",
    {},
    { operator: "on", person: "on", effective: "on" },
    { operator: "maybe", person: "on", effective: "on", decidedBy: "none" },
    { operator: "on", person: "on", effective: "on", decidedBy: "operator" },
    { operator: "on", person: "on", effective: "on", decidedBy: "none", extra: 1 },
  ])("prints no memory line for %j, which is not the closed block", async (value) => {
    expect(await status(value)).not.toContain("Memory:");
  });
});
