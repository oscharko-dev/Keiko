import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { model, question, tempState } from "../src/_support.js";
import { publishServingProcess } from "../src/capabilities.js";
import { executeLocalCommand } from "../src/commands.js";
import { createLocalRequests } from "../src/requests.js";
import { openLocalState } from "../src/state.js";

it("lists an open question without issuing a link to a listener that cannot prove its instance", async () => {
  const temp = tempState();
  const decoy = createServer((_request, response) => {
    response.statusCode = 204;
    response.end();
  });
  const ready = once(decoy, "listening");
  decoy.listen({ host: "127.0.0.1", port: 0 });
  await ready;
  try {
    const address = decoy.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing the test listener.");
    const state = openLocalState(temp.directory, model.correlationId);
    try {
      const requests = createLocalRequests(state, 20);
      await expect(requests.ask(question)).resolves.toMatchObject({ status: "pending" });
      publishServingProcess(state.db, { instance: "absent-serving-instance", port: address.port });
      const lines: string[] = [];
      await executeLocalCommand(
        { name: "list" },
        {
          stateDir: temp.directory,
          transport: "http",
          port: 0,
          requestsPerRun: 20,
          preferForm: false,
        },
        {
          interactive: true,
          read: () => Promise.resolve(undefined),
          write: (line) => {
            lines.push(line);
          },
        },
      );
      expect(lines.join("")).toContain(question.question);
      expect(lines.some((line) => line.includes("/link/"))).toBe(false);
      expect(state.db.prepare("SELECT count(*) AS total FROM capabilities").get()?.total).toBe(0);
    } finally {
      state.close();
    }
  } finally {
    const closed = once(decoy, "close");
    decoy.close();
    await closed;
    temp.close();
  }
});
