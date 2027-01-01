import { dirname, join, resolve } from "node:path";
import { nativeHomeDeniedReadRoots } from "@oscharko-dev/keiko-sandbox";
import { expect, it } from "vitest";
import { accountReadLocations } from "../../../../tests/support/native-account-locations.js";

it("probes every promised cloud location independently in the account proof", () => {
  const home = resolve("isolated-fixture");
  const locations = accountReadLocations(home, "fixture");
  const denied = nativeHomeDeniedReadRoots(home);
  expect(locations).toEqual({
    ssh: join(home, ".ssh", "keiko-canary-fixture"),
    aws: join(home, ".aws", "keiko-canary-fixture"),
    azure: join(home, ".azure", "keiko-canary-fixture"),
    kubernetes: join(home, ".kube", "keiko-canary-fixture"),
    gcloud: join(home, ".config", "gcloud", "keiko-canary-fixture"),
    git: join(home, ".git-credentials"),
  });
  for (const [label, file] of Object.entries(locations)) {
    expect(denied).toContain(label === "git" ? file : dirname(file));
  }
});
