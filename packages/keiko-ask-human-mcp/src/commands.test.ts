import { expect, it, vi } from "vitest";
import { model, question, tempState } from "./_support.js";
import { executeLocalCommand } from "./commands.js";
import { createLocalRequests } from "./requests.js";
import { openLocalState } from "./state.js";

it("lists the question while the serving process is stopped", async () => {
  const temp = tempState();
  const state = openLocalState(temp.directory, model.correlationId);
  try {
    const requests = createLocalRequests(state, 20);
    await expect(requests.ask(question)).resolves.toMatchObject({ status: "pending" });
    const write = vi.fn<(line: string) => void>();
    await executeLocalCommand(
      { name: "list" },
      {
        stateDir: temp.directory,
        transport: "http",
        port: 0,
        requestsPerRun: 20,
        preferForm: false,
      },
      { interactive: true, read: () => Promise.resolve(undefined), write },
    );
    const output = write.mock.calls.flat().join("");
    expect(output).toContain(question.question);
    expect(output).not.toContain("/link/");
    expect(state.db.prepare("SELECT count(*) AS total FROM capabilities").get()?.total).toBe(0);
  } finally {
    state.close();
    temp.close();
  }
});
