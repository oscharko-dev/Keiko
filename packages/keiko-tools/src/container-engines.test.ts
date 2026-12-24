import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendAvailability } from "@oscharko-dev/keiko-sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTAINER_ENGINE_QUESTIONS,
  servedBackends,
  servedHostBackends,
  type ContainerEngineAnswer,
  type ContainerEngineQuestions,
} from "./container-engines.js";

const NONE: BackendAvailability = {
  bubblewrap: false,
  unshare: false,
  seatbelt: false,
  docker: false,
  podman: false,
};
const MAC = { ...NONE, seatbelt: true, seatbeltDescendantOwner: true };
const WINDOWS = { ...NONE, windowsAppContainer: true };

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function folder(): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), "keiko-engines-")));
  folders.push(made);
  return made;
}

function answers(
  docker: ContainerEngineAnswer,
  podman: ContainerEngineAnswer,
): ContainerEngineQuestions {
  return {
    docker: vi.fn(() => Promise.resolve(docker)),
    podman: vi.fn(() => Promise.resolve(podman)),
  };
}

const context = (platform: NodeJS.Platform) =>
  ({ cwd: "/work/repo", processEnv: {}, platform }) as const;

describe("an installed container engine that does not answer (#4885, #4947)", () => {
  // The class: either engine, on every platform, whatever backend the host has beside it.
  it.each([
    ["macOS", "darwin", MAC],
    ["Windows", "win32", WINDOWS],
    ["Windows without the step supervisor", "win32", NONE],
    ["Linux without bubblewrap", "linux", NONE],
  ] as const)("counts as not installed on %s", async (_name, platform, host) => {
    for (const silent of ["refused", "unanswered", "rejected"] as const) {
      const installed = { ...host, docker: true, podman: true };
      const served = await servedBackends(installed, context(platform), answers(silent, silent));
      expect(served.availability).toEqual(host);
      expect(served.engines).toEqual([
        { engine: "docker", answer: silent },
        { engine: "podman", answer: silent },
      ]);
    }
  });

  it("gives the step to Podman when only Docker is stopped", async () => {
    const installed = { ...MAC, docker: true, podman: true };
    const served = await servedBackends(
      installed,
      context("darwin"),
      answers("refused", "answered"),
    );
    expect(served.availability).toEqual({ ...MAC, podman: true });
  });

  it("keeps a running Docker and does not ask Podman", async () => {
    const installed = { ...WINDOWS, docker: true, podman: true };
    const questions = answers("answered", "refused");
    expect((await servedBackends(installed, context("win32"), questions)).availability).toBe(
      installed,
    );
    expect(questions.podman).not.toHaveBeenCalled();
  });

  it("asks nothing where the step would not run in a container", async () => {
    const questions = answers("refused", "refused");
    const installed = { ...NONE, bubblewrap: true, docker: true, podman: true };
    expect(await servedBackends(installed, context("linux"), questions)).toEqual({
      availability: installed,
      engines: [],
    });
    expect(questions.docker).not.toHaveBeenCalled();
    const bare = { cwd: folder(), processEnv: { PATH: "" }, windowsAppContainer: false };
    expect(servedHostBackends({ ...bare, platform: "linux" }, questions)).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("asking Podman itself (#4885)", () => {
  // A stand-in for the client: it records what it was asked and ends as the real one does.
  function podman(script: string): { readonly bin: string; readonly cwd: string } {
    const bin = folder();
    writeFileSync(join(bin, "podman"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "podman"), 0o755);
    return { bin, cwd: folder() };
  }
  const ask = ({ bin, cwd }: ReturnType<typeof podman>): Promise<ContainerEngineAnswer> =>
    CONTAINER_ENGINE_QUESTIONS.podman({
      cwd,
      processEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: "/home/person" },
      platform: process.platform,
    });

  it("takes only a successful `podman info` for a running service", async () => {
    expect(await ask(podman('[ "$1" = info ] || exit 3'))).toBe("answered");
    expect(await ask(podman("echo 'Cannot connect to Podman' >&2; exit 125"))).toBe("refused");
  });

  it("asks with the emptied home a step gets, never the person's own", async () => {
    expect(await ask(podman('[ "$HOME" != /home/person ] && [ -z "$(ls -A "$HOME")" ]'))).toBe(
      "answered",
    );
  });

  it("ends a client that does not answer in time and says how it was ended", async () => {
    const { bin, cwd } = podman("exec sleep 60");
    const onTerminated = vi.fn();
    const answer = await CONTAINER_ENGINE_QUESTIONS.podman({
      cwd,
      processEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: "/home/person" },
      platform: process.platform,
      onTerminated,
    });
    expect(answer).toBe("unanswered");
    expect(onTerminated).toHaveBeenCalledWith(expect.objectContaining({ reason: "timeout" }));
  }, 20_000);

  it("reads a missing client as not running", async () => {
    // An empty PATH: a client the machine itself has installed must not answer for the missing one.
    const cwd = folder();
    const answer = await CONTAINER_ENGINE_QUESTIONS.podman({
      cwd,
      processEnv: { PATH: cwd, HOME: "/home/person" },
      platform: process.platform,
    });
    expect(answer).toBe("refused");
  });
});
