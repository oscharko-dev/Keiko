// The artifact gateway of a customer, set up on a disposable machine (#4931): a fresh Sonatype Nexus
// that everybody has to sign in to, with the package under test in a repository of its own and the
// public registries behind it. Its accounts give the answers a person can get: one that may read,
// one that expired and one that may read no package. A wrong password needs no account.
import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { ensureLabRepositories, labRepositories } from "../gateway-lab/nexus.mjs";

export const HOSTED_NPM = "keiko-lab-npm-hosted";
const STARTUP_MS = 300_000;
const READER_ROLE = "keiko-lab-reader";
const NOBODY_ROLE = "keiko-lab-without-packages";

const basic = ({ user, password }) =>
  `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;

/** The administrator's side of the REST API. An unexpected answer names its step, never a body. */
function administration(url, admin) {
  return async (method, path, { body, accept = [200, 201, 204] } = {}) => {
    const response = await globalThis.fetch(new URL(`service/rest${path}`, url), {
      method,
      headers: {
        authorization: basic(admin),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!accept.includes(response.status)) {
      throw new Error(`gateway setup: ${method} ${path} answered ${response.status}`);
    }
    return /^[[{]/u.test(text) ? JSON.parse(text) : undefined;
  };
}

/** Waits until the gateway can write, which it reports on its own. */
async function gatewayReady(url, durationMs = STARTUP_MS) {
  const end = Date.now() + durationMs;
  while (Date.now() < end) {
    try {
      const answer = await globalThis.fetch(new URL("service/rest/v1/status/writable", url));
      if (answer.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await sleep(2_000);
  }
  throw new Error("the gateway did not start in time");
}

const readPrivileges = (format, name) =>
  ["browse", "read"].map((action) => `nx-repository-view-${format}-${name}-${action}`);

const account = (userId, role, status) => ({
  ...{ userId, firstName: "Lab", lastName: userId, emailAddress: `${userId}@example.invalid` },
  ...{ status, roles: [role] },
});

async function addAccount(call, userId, role) {
  const password = randomBytes(18).toString("hex");
  await call("POST", "/v1/security/users", {
    body: { ...account(userId, role, "active"), password },
  });
  return { user: userId, password };
}

/** Nexus ends an account by its status; a person sees the same answer as for an expired one. */
async function addExpiredAccount(call) {
  const expired = await addAccount(call, "keiko-lab-expired", READER_ROLE);
  await call("PUT", `/v1/security/users/${expired.user}`, {
    body: { ...account(expired.user, READER_ROLE, "disabled"), source: "default" },
  });
  return expired;
}

async function addRoles(call) {
  const { npmGroup, pypiProxy } = labRepositories();
  const roles = [
    [READER_ROLE, [...readPrivileges("npm", npmGroup), ...readPrivileges("pypi", pypiProxy)]],
    [NOBODY_ROLE, []],
  ];
  for (const [id, privileges] of roles) {
    await call("POST", "/v1/security/roles", {
      body: { id, name: id, description: "", privileges, roles: [] },
    });
  }
}

/**
 * Sets a fresh gateway up and returns its accounts. The licence agreement is accepted for this
 * disposable instance only, which delivers no package before.
 */
export async function setUpGateway({ url, adminPasswordFile }) {
  await gatewayReady(url);
  const admin = { user: "admin", password: readFileSync(adminPasswordFile, "utf8").trim() };
  const call = administration(url, admin);
  const agreement = await call("GET", "/v1/system/eula");
  await call("POST", "/v1/system/eula", { body: { ...agreement, accepted: true } });
  await call("PUT", "/v1/security/anonymous", {
    body: { enabled: false, userId: "anonymous", realmName: "NexusAuthorizingRealm" },
  });
  await ensureLabRepositories({ url }, admin);
  await call("POST", "/v1/repositories/npm/hosted", {
    body: {
      ...{ name: HOSTED_NPM, online: true },
      storage: {
        blobStoreName: "default",
        strictContentTypeValidation: true,
        writePolicy: "ALLOW",
      },
    },
  });
  const { npmGroup, npmProxy } = labRepositories();
  await call("PUT", `/v1/repositories/npm/group/${npmGroup}`, {
    body: {
      ...{ name: npmGroup, online: true },
      storage: { blobStoreName: "default", strictContentTypeValidation: true },
      group: { memberNames: [HOSTED_NPM, npmProxy] },
    },
  });
  await addRoles(call);
  return {
    admin,
    reader: await addAccount(call, "keiko-lab-reader", READER_ROLE),
    expired: await addExpiredAccount(call),
    withoutPackages: await addAccount(call, "keiko-lab-visitor", NOBODY_ROLE),
  };
}

async function main([action, ...rest]) {
  if (action === "setup") {
    const [url, adminPasswordFile, accountsFile] = rest;
    const accounts = await setUpGateway({ url, adminPasswordFile });
    writeFileSync(accountsFile, JSON.stringify({ url, ...accounts }), { mode: 0o600 });
    process.stdout.write("the gateway asks everybody for a login\n");
  } else if (action === "npmrc") {
    const [accountsFile, file] = rest;
    const { url, admin } = JSON.parse(readFileSync(accountsFile, "utf8"));
    const { host, pathname } = new URL(`repository/${HOSTED_NPM}/`, url);
    const auth = basic(admin).slice("Basic ".length);
    writeFileSync(file, `//${host}${pathname}:_auth=${auth}\n`, { mode: 0o600 });
  } else {
    throw new Error(
      "usage: gateway-server.mjs setup URL PASSWORD_FILE ACCOUNTS | npmrc ACCOUNTS FILE",
    );
  }
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
