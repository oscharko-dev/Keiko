import { expect, it, vi } from "vitest";
import {
  createJiraCatalogDiscoveryProvider,
  jiraToolsForIdentities as projectIdentities,
  type JiraCatalogDiscoveryContext,
  type JiraDiscoveryDispatch,
} from "./jiraCatalogDiscovery.js";
import * as provider from "./jiraManagedProvider.js";

const dispatch: JiraDiscoveryDispatch = {
  require(condition, _status, reason): asserts condition {
    if (!condition) throw new TypeError(reason);
  },
  faultReason: () => undefined,
};

function fixture(): {
  readonly discover: ReturnType<
    ReturnType<typeof createJiraCatalogDiscoveryProvider>["tools"]
  >[number];
  readonly context: JiraCatalogDiscoveryContext;
} {
  const discover = createJiraCatalogDiscoveryProvider(dispatch)
    .tools()
    .find((tool) => tool.name === "jira.discover");
  if (discover === undefined) throw new TypeError("Missing discovery tool");
  const context: JiraCatalogDiscoveryContext = {
    invocationId: "discovery-invocation",
    correlationId: "discovery-proof",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    jiraDiscoveryResultFits: () => true,
  };
  return { discover, context };
}

function jiraToolsForIdentities(identities: readonly string[]): readonly string[] {
  return projectIdentities(identities, dispatch);
}

it("lists and resolves registry identities without compiling unrelated schemas", async () => {
  const all = vi.spyOn(provider, "jiraOperationContracts").mockImplementation(() => {
    throw new TypeError("Unrelated invalid descriptor");
  });
  // Ranking by ordinary words reads the generated summary table: no descriptor is built, so
  // a turn that never calls discover pays nothing, and one that does pays no compile (#4357).
  const one = vi.spyOn(provider, "jiraOperationForTool").mockImplementation(() => {
    throw new TypeError("Unrelated invalid descriptor");
  });
  try {
    const f = fixture();
    expect((await f.discover.execute({ maxResults: 1 }, f.context)).data.items).toHaveLength(1);
    const ranked = await f.discover.execute({ query: "who am I", maxResults: 3 }, f.context);
    expect((ranked.data.items as readonly { tool: string }[])[0]?.tool).toBe("jira_myself");
    expect(jiraToolsForIdentities(["GET /rest/api/2/project"])).toEqual(["jira.projects"]);
    expect(all).not.toHaveBeenCalled();
    expect(one).not.toHaveBeenCalled();
    expect(() => provider.jiraOperationForTool("jira.projects")).toThrow(
      "Unrelated invalid descriptor",
    );
    expect(one).toHaveBeenCalledOnce();
  } finally {
    all.mockRestore();
    one.mockRestore();
  }
});
