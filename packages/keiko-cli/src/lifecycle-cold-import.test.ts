import { expect, it } from "vitest";

// Keep this in its own isolated file. The busy-start suite warms this module in beforeAll,
// so measuring it there would time a cache hit. Importing the handoff dependency is sufficient.
it("loads the cold launcher pairing dependency within the startup test budget", async () => {
  const server = await import("@oscharko-dev/keiko-server");
  expect(server.mintLauncherPairingAttestation).toBeTypeOf("function");
}, 120_000);
