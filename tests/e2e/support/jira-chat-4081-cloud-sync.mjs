import { createInMemoryJiraFixture } from "@oscharko-dev/keiko-connectors";

const cloudUrl = "https://keiko-sync-fixture.atlassian.net";
export const cloudEmbeddingId = "text-embedding-3-small";

function fixturePort() {
  const search = createInMemoryJiraFixture({
    baseUrl: cloudUrl,
    projects: [
      {
        key: "KEIKO",
        issues: [
          {
            issueId: "10100",
            key: "KEIKO-1",
            summary: "Check brake sensor measurements",
            updated: "2026-01-02T03:04:05.000+0000",
          },
        ],
      },
    ],
  });
  return async (request) => {
    const url = new URL(request.url);
    if (url.origin !== cloudUrl) throw new TypeError("Unexpected Jira Cloud fixture host");
    const heldSearch = url.searchParams.get("jql")?.includes("status = Closed") === true;
    if (!heldSearch) return search(request);
    const signal = request.signal;
    if (signal === undefined) throw new TypeError("Jira sync request has no cancellation signal");
    if (!signal.aborted)
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { kind: "network-error" };
  };
}

/** Provision one Cloud credential for the real scope and sync controls. Data Center keeps TLS. */
export function attachCloudSyncFixture(deps) {
  const credentials = deps.atlassianConnectorCredentials;
  const fixture = credentials.custody.create({
    provider: "jira",
    deployment: "cloud",
    displayName: "Jira Cloud sync fixture",
    baseUrl: cloudUrl,
    authScheme: "basic-api-token",
    accountEmail: "fixture@example.invalid",
    apiToken: "synthetic-cloud-sync-fixture",
  });
  const defaultFactory = credentials.httpBodyPortFactory;
  const remote = fixturePort();
  Object.assign(credentials, {
    httpBodyPortFactory: (metadata, ...args) =>
      metadata.authRef === fixture.authRef ? remote : defaultFactory(metadata, ...args),
  });
  Object.assign(deps, {
    localKnowledgeEmbeddingRequest: async ({ modelId }) => ({
      ok: true,
      value: { modelId, vector: new Float32Array(1536).fill(1) },
    }),
  });
}
