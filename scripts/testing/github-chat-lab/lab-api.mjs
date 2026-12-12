import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { LabError, requireLab } from "./lab-session.mjs";

const API = "https://api.github.com";
const MAX_RESPONSE_BYTES = 2_000_000;
const REQUEST_TIMEOUT_MS = 30_000;
export const SYNTHETIC_LAB_REPOSITORY_DESCRIPTION = "Synthetic GitHub connector qualification lab";

function requestUrl(path) {
  requireLab(
    typeof path === "string" &&
      path.startsWith("/") &&
      !path.startsWith("//") &&
      !path.includes("\\"),
    "bad-api-route",
  );
  const url = new URL(path, API);
  requireLab(url.origin === API && !url.hash && !url.username && !url.password, "bad-api-route");
  return url;
}

function requestSignal(trigger) {
  const timeout = globalThis.AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return trigger === undefined ? timeout : globalThis.AbortSignal.any([timeout, trigger]);
}

async function parseBody(response, media) {
  if (response.body === null) return undefined;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      requireLab(length <= MAX_RESPONSE_BYTES, "github-response-too-large");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  if (length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (media === "diff") return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new LabError("github-invalid-json");
  }
}

function requestOptions(token, signal, method, data, media) {
  const headers = {
    Accept: media === "diff" ? "application/vnd.github.diff" : "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const init = { headers, method, redirect: "manual", signal: requestSignal(signal) };
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(data);
  }
  return init;
}

async function projectResponse(response, statusOnly, media) {
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new LabError("github-redirect-refused");
  }
  const summary = { status: response.status, headers: response.headers };
  if (response.ok && !statusOnly) return { ...summary, value: await parseBody(response, media) };
  await response.body?.cancel();
  return summary;
}

/** Internal GitHub transport. All failures crossing the CLI boundary are closed labels. */
export function labApi(token, { fetchImpl = globalThis.fetch, signal } = {}) {
  return async function api(
    path,
    { method = "GET", data, media = "json", statusOnly = false } = {},
  ) {
    const url = requestUrl(path);
    const init = requestOptions(token, signal, method, data, media);
    try {
      return await projectResponse(await fetchImpl(url, init), statusOnly, media);
    } catch (error) {
      if (error instanceof LabError) throw error;
      throw new LabError(signal?.aborted ? "journey-interrupted" : "github-transport-failed");
    }
  };
}

const UPLOADS = "https://uploads.github.com";
const ASSET_ROUTE =
  /^\/repos\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\/releases\/[1-9]\d{0,18}\/assets$/u;
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const ASSET_MAX_BYTES = 4096;

function uploadUrl(path, name, text) {
  requireLab(
    typeof path === "string" && ASSET_ROUTE.test(path) && ASSET_NAME.test(name ?? ""),
    "bad-api-route",
  );
  requireLab(
    typeof text === "string" && Buffer.byteLength(text) <= ASSET_MAX_BYTES,
    "bad-api-route",
  );
  const url = new URL(path, UPLOADS);
  url.searchParams.set("name", name);
  requireLab(
    url.origin === UPLOADS && !url.hash && !url.username && !url.password,
    "bad-api-route",
  );
  return url;
}

/**
 * Upload of one small synthetic text asset to a release, under the same rules as the rest of the lab
 * transport: one fixed GitHub upload origin, the lab credential in the header only, redirects
 * refused, a closed route and name grammar, and a tiny body.
 */
export function labUploadApi(token, { fetchImpl = globalThis.fetch, signal } = {}) {
  return async function upload(path, name, text) {
    const url = uploadUrl(path, name, text);
    const init = requestOptions(token, signal, "POST", undefined, "json");
    init.headers["Content-Type"] = "text/plain";
    init.body = text;
    try {
      return await projectResponse(await fetchImpl(url, init), false, "json");
    } catch (error) {
      if (error instanceof LabError) throw error;
      throw new LabError(signal?.aborted ? "journey-interrupted" : "github-transport-failed");
    }
  };
}

const LOG_ROUTE =
  /^\/repos\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\/actions\/jobs\/[1-9]\d{0,18}\/logs$/u;
const LOG_STORAGE_SUFFIXES = [".blob.core.windows.net", ".actions.githubusercontent.com"];
const LOG_MAX_BYTES = 16 * 1024 * 1024;

function logStorageUrl(location) {
  const url = typeof location === "string" ? URL.parse(location) : null;
  requireLab(
    url !== null &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      LOG_STORAGE_SUFFIXES.some((suffix) => url.hostname.toLowerCase().endsWith(suffix)),
    "github-log-storage-refused",
  );
  return url;
}

async function boundedText(response) {
  requireLab(response.ok && response.body !== null, "github-log-unreadable");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    requireLab(length <= LOG_MAX_BYTES, "github-response-too-large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A failed job's log as GitHub serves it, read independently of Keiko: the credential goes to the
 * API only, the one redirect is followed to GitHub's own log storage without it, and nothing else.
 */
export function labJobLogApi(token, { fetchImpl = globalThis.fetch, signal } = {}) {
  return async function readJobLog(path) {
    requireLab(typeof path === "string" && LOG_ROUTE.test(path), "bad-api-route");
    try {
      const first = await fetchImpl(
        requestUrl(path),
        requestOptions(token, signal, "GET", undefined, "json"),
      );
      await first.body?.cancel();
      requireLab(first.status === 302, "github-log-redirect-missing");
      const storage = logStorageUrl(first.headers.get("location"));
      const second = await fetchImpl(storage, {
        method: "GET",
        redirect: "manual",
        headers: { Accept: "text/plain", "Accept-Encoding": "identity" },
        signal: requestSignal(signal),
      });
      return await boundedText(second);
    } catch (error) {
      if (error instanceof LabError) throw error;
      throw new LabError(signal?.aborted ? "journey-interrupted" : "github-transport-failed");
    }
  };
}

export function expectGitHub(response, expected, code) {
  requireLab(response.status === expected, code);
  return response.value;
}

export async function assertLabRepository(api, repository) {
  const response = await api(`/repos/${repository}`);
  const repo = expectGitHub(response, 200, "lab-repository-access-required");
  requireLab(
    repo?.private === true && repo.full_name === repository && !repo.fork && !repo.archived,
    "synthetic-private-repository-required",
  );
  requireLab(
    repo.description === SYNTHETIC_LAB_REPOSITORY_DESCRIPTION,
    "synthetic-lab-marker-required",
  );
  requireLab(
    Number.isSafeInteger(repo.id) &&
      /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}$/u.test(repo.default_branch),
    "lab-repository-identity-invalid",
  );
  return { ...repo, classicScopes: response.headers.get("x-oauth-scopes") };
}

async function requireRateLimit(api, actor, minimumRest) {
  const limit = expectGitHub(await api("/rate_limit"), 200, `${actor}-rate-limit-unavailable`);
  requireLab(
    Number(limit?.resources?.core?.remaining) >= minimumRest &&
      Number(limit?.resources?.graphql?.remaining) >= 50,
    `${actor}-rate-limit-headroom-required`,
  );
}

export async function githubActor(api, actor, minimumRest = 200) {
  const response = await api("/user");
  requireLab(response.status !== 401, `${actor}-token-invalid`);
  if (response.headers.get("x-github-sso")?.startsWith("required")) {
    throw new LabError(`${actor}-organization-sso-required`);
  }
  const user = expectGitHub(response, 200, `${actor}-identity-permission-required`);
  requireLab(
    Number.isSafeInteger(user?.id) && typeof user.login === "string",
    `${actor}-identity-invalid`,
  );
  await requireRateLimit(api, actor, minimumRest);
  return user;
}

export async function graphql(api, query, variables, code) {
  const response = await api("/graphql", { method: "POST", data: { query, variables } });
  const result = expectGitHub(response, 200, code);
  requireLab(!result?.errors?.length && result?.data, code);
  return result.data;
}
