import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeWorkspace } from "./_support.js";
import { fetchPythonPackages, type PythonFetchDeps } from "./python-fetch.js";

// The real pip against an index behind a private certificate, as a company's Nexus is (#4931).
const available =
  spawnSync("python3", ["-I", "-P", "-m", "pip", "--version"]).status === 0 &&
  spawnSync("openssl", ["version"]).status === 0;

const WHEEL = [
  "import sys,zipfile",
  "z=zipfile.ZipFile(sys.argv[1],'w')",
  "i='plain-1.0.dist-info'",
  "z.writestr('plain/__init__.py','')",
  "z.writestr(i+'/METADATA','Metadata-Version: 2.1\\nName: plain\\nVersion: 1.0\\n')",
  "z.writestr(i+'/WHEEL','Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
  "z.writestr(i+'/RECORD','')",
].join("\n");
const WHEEL_NAME = "plain-1.0-py3-none-any.whl";

describe.runIf(available)("the Python fetch behind a private certificate", () => {
  let folder = "";
  let server: Server | undefined;
  let indexUrl = "";

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "keiko-python-tls-"));
    const file = (name: string): string => join(folder, name);
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
        ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
        ...["-keyout", file("key.pem"), "-out", file("cert.pem")],
      ],
      { stdio: "ignore" },
    );
    execFileSync("python3", ["-c", WHEEL, file(WHEEL_NAME)]);
    server = createServer(
      { key: readFileSync(file("key.pem")), cert: readFileSync(file("cert.pem")) },
      (request, response) => {
        const wheel = request.url?.endsWith(".whl") === true;
        response.writeHead(200, {
          "content-type": wheel ? "application/octet-stream" : "text/html",
        });
        response.end(
          wheel ? readFileSync(file(WHEEL_NAME)) : `<a href="/${WHEEL_NAME}">${WHEEL_NAME}</a>`,
        );
      },
    );
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    // By name, as a company's index is: pip 25.1 with Python 3.14 crashes in its own certificate
    // check on an index given as an IP address.
    indexUrl = `https://localhost:${String((server.address() as AddressInfo).port)}/simple/`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });

  async function fetch(extraCaFile: string | undefined): Promise<string> {
    const workspace = makeWorkspace();
    workspace.writeFile("requirements.txt", "plain\n");
    const python = execFileSync("python3", ["-c", "import sys;print(sys.executable)"], {
      encoding: "utf8",
    }).trim();
    const deps: PythonFetchDeps = {
      workspace: workspace.info,
      fs: nodeWorkspaceFs,
      spawn,
      processEnv: { PATH: process.env.PATH },
      now: Date.now,
      resolveExecutable: () => python,
      source: { indexUrl, extraCaFile },
    };
    const { summary, excerpt } = await fetchPythonPackages(deps);
    rmSync(workspace.root, { recursive: true, force: true });
    // A failure the sentence does not explain shows what pip itself wrote.
    const unexplained = summary.detail?.startsWith("pip install ") === true;
    return `${summary.state}: ${summary.detail ?? ""}${unexplained ? JSON.stringify(excerpt) : ""}`;
  }

  it("installs when the company's certificate is named", async () => {
    expect(await fetch(join(folder, "cert.pem"))).toBe("installed: ");
  }, 60_000);

  it("says the certificate is not trusted, and never skips it", async () => {
    expect(await fetch(undefined)).toBe(
      "failed: the certificate of the Python package index is not trusted",
    );
  }, 120_000);
});
