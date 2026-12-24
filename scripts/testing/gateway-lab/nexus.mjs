// Gateway lab (#4877, #4857): the artifact gateway side. Talks to a Sonatype Nexus Repository
// through its REST API only: it creates the lab's own repositories when asked (`--setup`), never
// changes any other setting of the instance, and reads the release the gateway serves.

import { Buffer } from "node:buffer";
import { URL } from "node:url";

const LAB_REPOSITORIES = Object.freeze({
  npmProxy: "keiko-lab-npm-proxy",
  npmGroup: "keiko-lab-npm-group",
  pypiProxy: "keiko-lab-pypi-proxy",
  mavenProxy: "keiko-lab-maven",
});

export function labRepositories() {
  return LAB_REPOSITORIES;
}

function authorization(user, password) {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

async function nexusRequest(nexus, credentials, method, path, body) {
  const response = await globalThis.fetch(new URL(`service/rest${path}`, nexus.url), {
    method,
    headers: {
      authorization: authorization(credentials.user, credentials.password),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined,
  };
}

const STORAGE = { blobStoreName: "default", strictContentTypeValidation: true };

function proxyRepository(name, remoteUrl, useTrustStore) {
  return {
    name,
    online: true,
    storage: STORAGE,
    proxy: { remoteUrl, contentMaxAge: 1440, metadataMaxAge: 5 },
    negativeCache: { enabled: true, timeToLive: 1440 },
    httpClient: { blocked: false, autoBlock: true, connection: { useTrustStore } },
  };
}

/**
 * Creates the lab's npm proxy, npm group, PyPI proxy and Maven proxy when they are absent. Returns the names it
 * created, so the report says exactly what the lab changed on the gateway.
 */
export async function ensureLabRepositories(nexus, admin, options = {}) {
  const existing = await nexusRequest(nexus, admin, "GET", "/v1/repositories");
  if (existing.status !== 200) throw new Error(`nexus-repositories-unreadable:${existing.status}`);
  const names = new Set(existing.json.map((repository) => repository.name));
  const created = [];
  const create = async (format, type, body) => {
    if (names.has(body.name)) return;
    const result = await nexusRequest(
      nexus,
      admin,
      "POST",
      `/v1/repositories/${format}/${type}`,
      body,
    );
    if (result.status !== 201)
      throw new Error(`nexus-repository-create-failed:${body.name}:${result.status}`);
    created.push(body.name);
  };
  const trustStore = options.useTrustStore === true;
  await create(
    "npm",
    "proxy",
    proxyRepository(LAB_REPOSITORIES.npmProxy, "https://registry.npmjs.org", trustStore),
  );
  await create("npm", "group", {
    name: LAB_REPOSITORIES.npmGroup,
    online: true,
    storage: STORAGE,
    group: { memberNames: [LAB_REPOSITORIES.npmProxy] },
  });
  await create(
    "pypi",
    "proxy",
    proxyRepository(LAB_REPOSITORIES.pypiProxy, "https://pypi.org", trustStore),
  );
  await create("maven", "proxy", {
    ...proxyRepository(LAB_REPOSITORIES.mavenProxy, "https://repo1.maven.org/maven2/", trustStore),
    maven: { versionPolicy: "RELEASE", layoutPolicy: "PERMISSIVE" },
    // A first request that misses upstream must not stay a miss for a day.
    negativeCache: { enabled: false, timeToLive: 1440 },
  });
  return created;
}

/** The URLs the lab's clients are configured with. */
export function labSources(nexus) {
  const base = new URL(nexus.url);
  return {
    npmRegistry: new URL(`repository/${LAB_REPOSITORIES.npmGroup}/`, base).href,
    pypiIndex: new URL(`repository/${LAB_REPOSITORIES.pypiProxy}/simple/`, base).href,
    mavenRepository: new URL(`repository/${LAB_REPOSITORIES.mavenProxy}/`, base).href,
  };
}

/**
 * The `latest` dist-tag the gateway serves for a package, from its packument as npm reads it (Nexus
 * does not serve npm's separate dist-tags endpoint on every repository type).
 */
export async function gatewayLatest(nexus, credentials, packageName) {
  const { npmRegistry } = labSources(nexus);
  const response = await globalThis.fetch(new URL(encodeURIComponent(packageName), npmRegistry), {
    headers: {
      authorization: authorization(credentials.user, credentials.password),
      accept: "application/vnd.npm.install-v1+json",
    },
  });
  if (!response.ok) return undefined;
  const packument = await response.json();
  const latest = packument["dist-tags"]?.latest;
  return typeof latest === "string" ? latest : undefined;
}
