import { expect, it, vi } from "vitest";
import { JIRA_MANAGED_READ_TOOLS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  createJiraProviderForCatalog,
  jiraOperationForTool,
} from "@oscharko-dev/keiko-connectors/jira-provider";

it("starts the Jira provider and lists canonical tools without server state or a connection", () => {
  const connection = vi.fn((): never => {
    throw new Error("Listing tools must not open Jira");
  });
  const provider = createJiraProviderForCatalog(connection);
  const tools = provider.tools();

  expect(provider.id).toBe("jira");
  expect(tools.map(({ name }) => name)).toStrictEqual(JIRA_MANAGED_READ_TOOLS);
  for (const { name, descriptor, risk } of tools) {
    expect(risk).toBe("read");
    expect(descriptor).toBe(jiraOperationForTool(name)?.declaration.descriptor);
  }
  expect(connection).not.toHaveBeenCalled();
});
