import { createHash } from "node:crypto";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { verificationLock, verificationRegistry } from "./support/verification-registry.js";

describe("editor verification npm fixture", () => {
  it("serves the locked testing tools from loopback and refuses unknown tarballs", async () => {
    const { server, packages } = verificationRegistry();
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing registry port");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      const manifest = { devDependencies: { vitest: "*", typescript: "*" } };
      const lock = JSON.parse(verificationLock(origin, JSON.stringify(manifest))) as {
        packages: Record<string, { resolved: string; integrity: string }>;
      };
      expect(lock.packages[""]).toEqual(manifest);
      for (const [location, archive] of packages) {
        expect(lock.packages[location]?.resolved).toBe(origin + archive.path);
        const response = await fetch(origin + archive.path);
        expect(response.status, location).toBe(200);
        const digest = createHash("sha512")
          .update(new Uint8Array(await response.arrayBuffer()))
          .digest("base64");
        expect(`sha512-${digest}`).toBe(archive.entry.integrity);
      }
      expect(packages.has("node_modules/typescript")).toBe(true);
      expect(packages.has("node_modules/vitest")).toBe(true);
      expect(packages.has("node_modules/@playwright/test")).toBe(false);
      expect((await fetch(origin + "/unlisted.tgz")).status).toBe(404);
      expect((await fetch(origin + "/healthz")).status).toBe(200);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
