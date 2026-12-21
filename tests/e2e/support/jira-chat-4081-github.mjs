import { createGitHubConnectionRuntime } from "../../../packages/keiko-server/dist/github/wiring.js";
import { createGitHubPodRuntime } from "../../../packages/keiko-server/dist/github/podRuntime.js";

const repositoryOwner = "keiko-fixture";
const repositories = ["guide", "samples"].map((name, index) => ({
  id: index + 10,
  name,
  owner: { login: repositoryOwner },
  full_name: `${repositoryOwner}/${name}`,
  permissions: { pull: true },
}));

const acceptedAuthorization = new Set([
  "Bearer synthetic-github-browser-original",
  "Bearer synthetic-github-browser-replacement",
]);

function responseFor(pathname) {
  if (pathname === "/user")
    return globalThis.Response.json({ id: 21, login: "keiko-fixture-user" });
  if (pathname === "/user/repos") return globalThis.Response.json(repositories);
  const repository = repositories.find((item) => pathname === `/repos/${item.full_name}`);
  if (repository !== undefined) return globalThis.Response.json(repository);
  const pullRequests = repositories.some((item) => pathname === `/repos/${item.full_name}/pulls`);
  if (pullRequests) return globalThis.Response.json([]);
  return globalThis.Response.json({ message: "Not available in the fixture" }, { status: 404 });
}

async function fetchGitHubFixture(input, init) {
  const url = new URL(input instanceof globalThis.Request ? input.url : input);
  if (url.origin !== "https://api.github.com" || (init?.method ?? "GET") !== "GET") {
    throw new TypeError("Unexpected GitHub fixture request");
  }
  const authorization = new globalThis.Headers(init?.headers).get("authorization");
  if (!acceptedAuthorization.has(authorization)) {
    return globalThis.Response.json({ message: "Synthetic denied identity" }, { status: 401 });
  }
  return responseFor(url.pathname);
}

/** Reuse the production credential custody and Pod store. Only the GitHub transport is synthetic. */
export function attachGitHubFixture(deps, configPath, activityLog) {
  const githubConnections = createGitHubConnectionRuntime({
    configPath,
    env: { KEIKO_OS_KEYCHAIN: "off" },
    activityLog,
    securityLogSink: activityLog,
    egress: () => undefined,
    fetchImpl: fetchGitHubFixture,
  });
  const githubPods = createGitHubPodRuntime({ configPath, connections: githubConnections });
  Object.assign(deps, { githubConnections, githubPods });
}
