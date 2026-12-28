import { once } from "node:events";
import { expect, it } from "vitest";

import { buildCspHeader } from "./csp.js";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { createUiServer } from "./server.js";

it("does not refund active indexing when a fatal listener error closes the server", async () => {
  const run = localKnowledgeIndexingRegistry.start("capsule-fatal-close");
  const server = createUiServer({ staticRoot: ".", csp: buildCspHeader([]), port: 0 });
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    server.once("error", () => undefined);
    server.emit("error", new Error("synthetic fatal listener error"));
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    expect(run.signal.aborted).toBe(false);
  } finally {
    if (server.listening) server.close();
    localKnowledgeIndexingRegistry.reset();
  }
});
