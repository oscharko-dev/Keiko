// ADR-0141 D2 for the development lane: the pairing secret travels on standard input only.
import { describe, expect, it, vi } from "vitest";
import { acceptedCodingAppSessionLauncherSecret } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  LAUNCHER_SECRET_CHANNEL_ENV,
  acceptedDevLauncherSecret,
  LAUNCHER_SECRET_ENV,
  launcherSecretHandoff,
  takeLauncherSecret,
  writeLauncherSecret,
} from "../lib/dev-launcher-secret.mjs";

const SECRET = "d".repeat(64);

describe("dev launcher secret", () => {
  // #4673: the dev lane applies the product's acceptance rule, never a variant of it.
  it.each([
    ["plain", SECRET],
    ["padded", `  ${SECRET}\n`],
    ["short", "d".repeat(31)],
    ["multibyte at the bound", "\u00e4".repeat(256)],
    ["multibyte over the bound", "\u00e4".repeat(257)],
    ["blank", "   "],
  ])("accepts a %s secret exactly as the product does", (_name, value) => {
    expect(acceptedDevLauncherSecret(value)).toBe(acceptedCodingAppSessionLauncherSecret(value));
  });

  it("reads the secret from standard input and removes every launcher name", () => {
    const env = { [LAUNCHER_SECRET_CHANNEL_ENV]: "stdin", KEEP: "1" };
    expect(takeLauncherSecret(env, () => `${SECRET}\n`)).toBe(SECRET);
    expect(env).toEqual({ KEEP: "1" });
  });

  it("honours and strips a secret a harness provisioned in the environment", () => {
    const env = { [LAUNCHER_SECRET_ENV]: SECRET };
    const read = vi.fn();
    expect(takeLauncherSecret(env, read)).toBe(SECRET);
    expect(read).not.toHaveBeenCalled();
    expect(env).toEqual({});
  });

  it("answers no secret when none was handed over", () => {
    expect(takeLauncherSecret({}, () => "")).toBeUndefined();
    expect(
      takeLauncherSecret({ [LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" }, () => "  "),
    ).toBeUndefined();
  });

  it("names only the channel in the child's environment and writes the secret once", () => {
    const handoff = launcherSecretHandoff(SECRET);
    expect(handoff.env).toEqual({ [LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" });
    expect(JSON.stringify(handoff.env)).not.toContain(SECRET);
    expect(launcherSecretHandoff(undefined)).toEqual({});
    const end = vi.fn();
    writeLauncherSecret({ stdin: { once: vi.fn(), end, destroy: vi.fn() } }, SECRET);
    expect(end).toHaveBeenCalledWith(SECRET);
  });
});
