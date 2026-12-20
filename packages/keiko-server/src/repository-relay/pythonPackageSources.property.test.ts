import { describe, expect, it } from "vitest";
import {
  arrayOf,
  checkProperty,
  oneOf,
  propertySettings,
  type Generator,
} from "../../../../tests/support/property-testing.js";
import { resolvePythonIndexes } from "./pythonPackageSources.js";

// #4877: whatever a pip or uv configuration holds, a resolved index URL never carries the
// person's user info. The credential leaves the URL or the index is refused.
const USERS = ["alice", "b%40b", "", "x"] as const;
const PASSWORDS = ["pw-0123456789", "short", "", "p%3As%2Fs-0123456789"] as const;
const HOSTS = ["nexus.example.test", "10.0.0.5:8081", "[::1]:3141"] as const;
const PATHS = ["simple/", "repository/pypi/simple", "", "a/b/c/"] as const;

interface Case {
  readonly urls: readonly string[];
  readonly tool: "pip" | "uv";
}

const url: Generator<string> = (random) => {
  const user = random.pick(USERS);
  const password = random.pick(PASSWORDS);
  const userinfo = random.chance(0.8) ? `${user}${random.chance(0.8) ? `:${password}` : ""}@` : "";
  return `${random.pick(["https", "http"])}://${userinfo}${random.pick(HOSTS)}/${random.pick(PATHS)}`;
};

const generate: Generator<Case> = (random) => ({
  urls: arrayOf(url, 1, 4)(random),
  tool: oneOf<"pip" | "uv">(
    () => "pip",
    () => "uv",
  )(random),
});

function configOf(value: Case): { pip: string[]; uv: string[] } {
  const [first = "", ...rest] = value.urls;
  if (value.tool === "pip")
    return { pip: [`[global]\nindex-url = ${first}\nextra-index-url = ${rest.join(" ")}`], uv: [] };
  return {
    pip: [],
    uv: [
      `index-url = "${first}"\nextra-index-url = [${rest.map((entry) => `"${entry}"`).join(", ")}]`,
    ],
  };
}

describe("resolvePythonIndexes (property, #4877)", () => {
  it("never leaves user info in a resolved index URL", async () => {
    const name = "python indexes never keep user info";
    let withUserinfo = 0;
    await checkProperty({
      name,
      generate,
      property: (value) => {
        if (value.urls.some((entry) => entry.includes("@"))) withUserinfo += 1;
        const resolved = resolvePythonIndexes(configOf(value), {});
        for (const tool of [resolved.pip, resolved.uv]) {
          for (const index of [tool.index, ...tool.extras]) {
            if (index === undefined) continue;
            const parsed = new URL(index.url);
            expect(parsed.username).toBe("");
            expect(parsed.password).toBe("");
            expect(index.url.endsWith("/")).toBe(true);
          }
        }
      },
    });
    // Vacuity guard: most generated cases carried user info to remove.
    expect(withUserinfo).toBeGreaterThan(propertySettings({ name }).runs / 2);
  });
});
