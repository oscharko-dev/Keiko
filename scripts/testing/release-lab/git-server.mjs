// A Git server on this machine that asks everybody for a login, as a company's own server does. Git's
// own HTTP backend answers the protocol, so a commit that arrives here came through a real push.
import { Buffer } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { withoutPaths } from "./customer-coding-task.mjs";

const LOGIN = "lab-person";
const HEADER_END = "\r\n\r\n";

const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: "pipe", ...options }).trim();

/** What Git's backend reads about a request, in the names of the CGI protocol. */
function backendEnvironment(request, folder) {
  const { pathname, search } = new URL(request.url, "http://127.0.0.1");
  const named = {
    CONTENT_TYPE: request.headers["content-type"],
    CONTENT_LENGTH: request.headers["content-length"],
    HTTP_CONTENT_ENCODING: request.headers["content-encoding"],
    GIT_PROTOCOL: request.headers["git-protocol"],
  };
  return {
    ...process.env,
    ...Object.fromEntries(Object.entries(named).filter(([, value]) => value !== undefined)),
    GIT_PROJECT_ROOT: folder,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: decodeURIComponent(pathname),
    QUERY_STRING: search.slice(1),
    REQUEST_METHOD: request.method,
    // Git takes a push only from somebody who signed in.
    REMOTE_USER: LOGIN,
  };
}

function writeBackendHead(response, head) {
  let status = 200;
  for (const line of head.split("\r\n")) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
    else response.setHeader(name, value);
  }
  response.writeHead(status);
}

/** Hands one request to Git's backend and its answer back. */
async function answerWithGit(request, response, folder, facts) {
  const backend = spawn("git", ["http-backend"], {
    env: backendEnvironment(request, folder),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  facts.running += 1;
  backend.once("close", () => (facts.running -= 1));
  // A caller that goes away must not leave the backend waiting for the rest of its request.
  response.on("close", () => backend.kill());
  // Without this a fault of the server would read as a push that Keiko could not do.
  backend.stderr.setEncoding("utf8").on("data", (text) => {
    process.stderr.write(`git server: ${withoutPaths(text).slice(0, 300)}\n`);
  });
  // The backend may answer and leave before it read the whole request.
  backend.stdin.on("error", () => undefined);
  const failed = once(backend, "error").then(([error]) => Promise.reject(error));
  request.pipe(backend.stdin);
  const relay = async () => {
    let head = Buffer.alloc(0);
    for await (const chunk of backend.stdout) {
      if (response.headersSent) {
        response.write(chunk);
        continue;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf(HEADER_END);
      if (end < 0) continue;
      writeBackendHead(response, head.subarray(0, end).toString("latin1"));
      response.write(head.subarray(end + HEADER_END.length));
    }
    if (!response.headersSent) response.writeHead(502);
    response.end();
  };
  await Promise.race([relay(), failed]);
}

/** Starts the server; `share` puts a project on it and answers the address of that project. */
export async function startGitServer(folder) {
  const password = randomBytes(24).toString("hex");
  const expected = `Basic ${Buffer.from(`${LOGIN}:${password}`).toString("base64")}`;
  const facts = { withoutLogin: 0, pushes: 0, running: 0 };
  const server = createServer((request, response) => {
    if (request.headers.authorization !== expected) {
      facts.withoutLogin += 1;
      response.writeHead(401, { "www-authenticate": 'Basic realm="Lab"' }).end();
      return;
    }
    if (request.method === "POST" && request.url.endsWith("/git-receive-pack")) facts.pushes += 1;
    answerWithGit(request, response, folder, facts).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${String(server.address().port)}`;
  return {
    facts,
    login: { address: `http://${LOGIN}:${password}@${host}`, secrets: [password, expected] },
    share(repository, name) {
      const bare = join(folder, "team", `${name}.git`);
      mkdirSync(dirname(bare), { recursive: true });
      git(["clone", "--bare", "--quiet", repository, bare]);
      return { bare, url: `http://${host}/team/${name}.git` };
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

/**
 * The Git settings of a person who works with that server: a name for commits and a stored login.
 * Only for an account that has no settings of its own, so nobody's real ones are ever changed.
 * Returns how to take them back.
 */
export function signInToGit(folder, { address }, run = git) {
  if (accountSettings(run) !== "") {
    throw new Error("not measured: this account already has Git settings of its own");
  }
  const file = join(folder, "git-logins").replaceAll("\\", "/");
  if (/[^\w./:-]/u.test(file)) throw new Error("not measured: Git reads this path as two words");
  writeFileSync(file, `${address}\n`, { mode: 0o600 });
  const set = (...args) => run(["config", "--global", ...args]);
  set("user.name", "Lab Person");
  set("user.email", "person@example.invalid");
  // The empty entry ends the machine's own list, which on Windows opens a sign-in window.
  set("--add", "credential.helper", "");
  set("--add", "credential.helper", `store --file=${file}`);
  return () => {
    for (const section of ["user", "credential"]) set("--remove-section", section);
  };
}

function accountSettings(run) {
  try {
    return run(["config", "--global", "--list"]);
  } catch (error) {
    if (error.status === undefined) throw error;
    return ""; // Git ends with an error when the account has no such file.
  }
}
