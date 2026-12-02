import { jiraProviderTestActivity } from "./_support.js";
import type { JiraManagedConnection } from "../jira-managed-connection.js";
import { expect, it, vi } from "vitest";
import { JIRA_MANAGED_READ_TOOLS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  createJiraProviderForCatalog,
  jiraAttemptToolResult,
  jiraOperationForTool,
} from "@oscharko-dev/keiko-connectors/jira-provider";

it("starts the Jira provider and lists canonical tools without server state or a connection", () => {
  const connection = vi.fn((): never => {
    throw new Error("Listing tools must not open Jira");
  });
  const provider = createJiraProviderForCatalog(jiraProviderTestActivity, connection);
  const tools = provider.tools();

  expect(provider.id).toBe("jira");
  expect(tools.map(({ name }) => name)).toStrictEqual(JIRA_MANAGED_READ_TOOLS);
  for (const { name, descriptor, risk } of tools) {
    expect(risk).toBe("read");
    expect(descriptor).toBe(jiraOperationForTool(name)?.declaration.descriptor);
  }
  expect(connection).not.toHaveBeenCalled();
});

it("records completion and release-scope refusal through the host's provider activity port", async () => {
  const activity = {
    recordCall: vi.fn(),
    recordReleaseScopeRefusal: vi.fn(),
  };
  const http = vi.fn<JiraManagedConnection["http"]>(() =>
    Promise.resolve({
      kind: "response",
      status: 200,
      bodyText: "[]",
      bodyBytes: 2,
      truncated: false,
    }),
  );
  const provider = createJiraProviderForCatalog(
    activity,
    () => ({ deployment: "data-center", baseUrl: "https://jira.example", http }),
    ["jira.projects", "jira.attach"],
    async (_operation, _args, _context, execute) =>
      jiraAttemptToolResult("rejected", await execute(vi.fn())),
  );
  const [read, refusedWrite] = provider.tools();
  if (read === undefined || refusedWrite === undefined)
    throw new TypeError("Missing selected tool");
  const context = {
    invocationId: "provider-observation",
    correlationId: "provider-observation",
    signal: new AbortController().signal,
    beforeEffect: (): boolean => true,
  };

  expect((await read.execute({}, context)).isError).not.toBe(true);
  expect((await refusedWrite.execute({ fileName: "synthetic.txt" }, context)).isError).toBe(true);
  expect(http).toHaveBeenCalledTimes(1);
  expect
    .soft(activity.recordCall)
    .toHaveBeenCalledExactlyOnceWith(
      context.correlationId,
      "jira.projects",
      "completed",
      undefined,
    );
  expect
    .soft(activity.recordReleaseScopeRefusal)
    .toHaveBeenCalledExactlyOnceWith(context.correlationId, "jira.attach");
});
