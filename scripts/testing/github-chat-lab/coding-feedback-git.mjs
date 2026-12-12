import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { Writable } from "node:stream";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { feedbackPath, finalText } from "./coding-feedback-fixture.mjs";
const exec = promisify(execFile);
// The Workbench's Git remote forwards smart HTTP only for this marked repository and a single
// fast-forward of the owned fixture ref. The model and local checkout receive no GitHub token.
function pushedHead(body, fixture) {
  const prefix = body.subarray(0, 4).toString("ascii");
  if (!/^[a-f0-9]{4}$/u.test(prefix)) return undefined;
  const length = Number.parseInt(prefix, 16);
  if (length < 86 || length > body.length - 4) return undefined;
  const command = body.subarray(4, length).toString("ascii").split("\0")[0].trimEnd().split(" ");
  const [before, after, ref] = command;
  if (command.length !== 3 || before !== fixture.initial || ref !== `refs/heads/${fixture.branch}`)
    return undefined;
  return after !== "0".repeat(40) &&
    /^[a-f0-9]{40}$/u.test(after) &&
    body.subarray(length, length + 4).toString("ascii") === "0000"
    ? after
    : undefined;
}

function gitEnv() {
  return {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
  };
}

export async function expectedFeedbackCommit(body, fixture) {
  const sha = pushedHead(body, fixture);
  if (!sha || !fixture.projectPath) return false;
  const git = async (...args) =>
    (
      await exec("git", ["-C", fixture.projectPath, ...args], {
        env: gitEnv(),
        maxBuffer: 65536,
        timeout: 10000,
      })
    ).stdout;
  const [parents, changed, content] = await Promise.all([
    git("rev-list", "--parents", "-n", "1", sha),
    git("diff-tree", "--no-commit-id", "--name-only", "-r", sha),
    git("show", `${sha}:${feedbackPath}`),
  ]);
  return (
    parents.trim() === `${sha} ${fixture.initial}` &&
    changed.trim() === feedbackPath &&
    content === finalText
  );
}

function allowedRpc(method, rpc, query) {
  if (method === "GET")
    return (
      rpc === "/info/refs" &&
      ["?service=git-upload-pack", "?service=git-receive-pack"].includes(query)
    );
  return method === "POST" && !query && ["/git-upload-pack", "/git-receive-pack"].includes(rpc);
}

async function requestBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function gitHeaders(req, auth) {
  const headers = { authorization: auth };
  for (const name of ["accept", "git-protocol", "content-type"])
    if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
  return headers;
}

async function forwardGit(req, res, fixture, localPath, repoPath, auth) {
  fixture.signal.throwIfAborted();
  const u = new URL(req.url, "http://127.0.0.1");
  const rpc = u.pathname.slice(localPath.length);
  if (!u.pathname.startsWith(localPath + "/") || !allowedRpc(req.method, rpc, u.search))
    return res.writeHead(403).end();
  const body = await requestBody(req);
  if (!body) return res.writeHead(413).end();
  if (rpc === "/git-receive-pack" && !(await expectedFeedbackCommit(body, fixture)))
    return res.writeHead(403).end();
  const reply = await globalThis.fetch("https://github.com" + repoPath + rpc + u.search, {
    method: req.method,
    headers: gitHeaders(req, auth),
    signal: fixture.signal,
    redirect: "error",
    ...(req.method === "POST" ? { body } : {}),
  });
  res.writeHead(reply.status, {
    "content-type": reply.headers.get("content-type") ?? "application/octet-stream",
  });
  if (reply.body) await reply.body.pipeTo(Writable.toWeb(res));
  else res.end();
}

export async function withLaboratoryGit(fixture, session, run) {
  const repoPath = "/" + fixture.repo.full_name + ".git";
  const localPath = "/" + randomBytes(24).toString("hex") + repoPath;
  const auth = "Basic " + Buffer.from("x-access-token:" + session.reviewerToken).toString("base64");
  const server = createServer((req, res) => {
    void forwardGit(req, res, fixture, localPath, repoPath, auth).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  try {
    return await run("http://127.0.0.1:" + server.address().port + localPath);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}
export async function checkout(directory, projectPath, url, fixture) {
  const env = gitEnv();
  const git = (args) => exec("git", args, { env, timeout: 60000, maxBuffer: 64000 });
  await git(["clone", "--quiet", "--single-branch", "--branch", fixture.branch, url, projectPath]);
  for (const [key, val] of [
    ["user.name", "Synthetic lab"],
    ["user.email", "synthetic@invalid"],
    ["credential.helper", ""],
  ])
    await git(["-C", projectPath, "config", key, val]);
  const signing = join(directory, "lab-signing-key");
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", signing], { env });
  for (const [key, val] of [
    ["gpg.format", "ssh"],
    ["user.signingkey", signing],
    ["commit.gpgsign", "true"],
  ])
    await git(["-C", projectPath, "config", key, val]);
}
