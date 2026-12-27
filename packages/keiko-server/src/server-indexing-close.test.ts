import { describe, expect, it } from "vitest";

import { buildCspHeader } from "./csp.js";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { createUiServer } from "./server.js";

describe("closing the server", () => {
  it("aborts a running indexing job at once, before the process can end", () => {
    const run = localKnowledgeIndexingRegistry.start("capsule-closing");
    const server = createUiServer({ staticRoot: ".", csp: buildCspHeader([]), port: 0 });

    server.close();

    expect(run.signal.aborted).toBe(true);
  });
});
