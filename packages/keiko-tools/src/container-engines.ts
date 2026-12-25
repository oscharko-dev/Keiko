// The one rule for a container engine that is installed but does not answer (#4885, #4947): it
// counts as not installed. A stopped Docker Desktop or Podman machine leaves its command on PATH, so
// a scan of PATH alone picks it, and the step is refused or fails inside the engine's client while
// the host has another backend that can enforce the same boundary. Every caller that lets a step
// pick its backend asks here first; what the engine would isolate never becomes weaker, because the
// selection itself (keiko-sandbox) is unchanged and refuses when nothing is left.
import { request } from "node:http";
import {
  LocalDockerEndpointUnavailableError,
  probeBackends,
  resolveLocalDockerEndpoint,
  selectEnforcingBackend,
  type BackendAvailability,
} from "@oscharko-dev/keiko-sandbox";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { CommandTimeoutError } from "./errors.js";
import { nodeSpawnFn, runCommand, type RunCommandDeps } from "./exec.js";
import { DEFAULT_SANDBOX_POLICY, type CommandRule } from "./types.js";

/** How an installed container engine answered (#4519); closed values only. */
export type ContainerEngineAnswer =
  "answered" | "refused" | "unanswered" | "rejected" | "foreign-platform";

const LOCAL_DOCKER_PING_TIMEOUT_MS = 2_000;
// Podman on Windows and macOS answers through its machine's connection, which takes longer than a
// local socket.
const PODMAN_INFO_TIMEOUT_MS = 5_000;
const PODMAN_INFO_ARGS = Object.freeze(["info", "--format", "{{.Host.Arch}}"]);
const PODMAN_INFO_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "podman", allowedSubcommands: Object.freeze(["info"]) },
]);

/**
 * How a local Docker engine answers its API's `GET /_ping` (#4519). `answered` (HTTP 200) is the
 * only running engine. `refused` is a connection that failed, such as a socket file a crashed or
 * stopped engine left behind: the file still stats as a socket, so only a request tells the two
 * apart. `unanswered` is no response within the timeout, and `rejected` any other response, such
 * as a socket whose engine is still starting. `foreign-platform` is an engine that names another
 * container platform than the Linux one the steps run in (Docker on Windows switched to Windows
 * containers): every step would fail inside it as if the project's check had failed. A Windows
 * named pipe is already proven served when it resolves (a pipe nobody serves does not exist), so
 * there only that platform answer changes anything.
 */
export function localDockerEngineAnswer(
  host: string,
  timeoutMs: number = LOCAL_DOCKER_PING_TIMEOUT_MS,
): Promise<ContainerEngineAnswer> {
  if (host.startsWith("npipe://")) {
    return pingAnswer(host.slice("npipe://".length), timeoutMs).then((answer) =>
      answer === "foreign-platform" ? answer : "answered",
    );
  }
  if (!host.startsWith("unix://")) return Promise.resolve("refused");
  return pingAnswer(host.slice("unix://".length), timeoutMs);
}

// The engine states its own platform on every response; a header an older engine omits is taken as
// the Linux one.
function pingStatusAnswer(status: number | undefined, ostype: unknown): ContainerEngineAnswer {
  if (status !== 200) return "rejected";
  return ostype === "windows" ? "foreign-platform" : "answered";
}

function pingAnswer(socketPath: string, timeoutMs: number): Promise<ContainerEngineAnswer> {
  return new Promise((resolve) => {
    const ping = request({
      socketPath,
      path: "/_ping",
      agent: false,
      timeout: timeoutMs,
    });
    ping.on("response", (response) => {
      // The answer is taken from the status and the headers; a body cut short afterwards changes nothing.
      response.on("error", () => {
        resolve("rejected");
      });
      response.resume();
      resolve(pingStatusAnswer(response.statusCode, response.headers.ostype));
    });
    ping.on("timeout", () => {
      resolve("unanswered");
      ping.destroy();
    });
    ping.on("error", () => {
      resolve("refused");
    });
    ping.end();
  });
}

/** What one question to an engine needs: the step's folder and the environment its client gets. */
export interface ContainerEngineContext {
  readonly cwd: string;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  /** Records how an engine question that did not answer in time was ended. */
  readonly onTerminated?: RunCommandDeps["onTerminated"];
}

async function dockerAnswer(context: ContainerEngineContext): Promise<ContainerEngineAnswer> {
  try {
    const endpoint = resolveLocalDockerEndpoint(context.processEnv, context.cwd, context.platform);
    return endpoint.kind === "available" ? await localDockerEngineAnswer(endpoint.host) : "refused";
  } catch (error) {
    if (error instanceof LocalDockerEndpointUnavailableError) return "refused";
    throw error;
  }
}

function questionWorkspace(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

/**
 * Whether Podman can run a container: `podman info` needs its service, so it fails while the
 * machine is stopped. It runs through the same command boundary and with the same emptied home as a
 * step, so it answers for the step and not for the person's own shell.
 */
async function podmanAnswer(context: ContainerEngineContext): Promise<ContainerEngineAnswer> {
  try {
    const result = await runCommand(
      {
        command: "podman",
        args: PODMAN_INFO_ARGS,
        cwd: undefined,
        timeoutMs: PODMAN_INFO_TIMEOUT_MS,
        signal: new AbortController().signal,
        onTerminated: context.onTerminated,
      },
      {
        workspace: questionWorkspace(context.cwd),
        policy: { ...DEFAULT_SANDBOX_POLICY, network: "inherit" },
        commandRules: PODMAN_INFO_RULES,
        spawn: nodeSpawnFn,
        processEnv: context.processEnv,
        now: Date.now,
      },
    );
    return result.exitCode === 0 ? "answered" : "refused";
  } catch (error) {
    return error instanceof CommandTimeoutError ? "unanswered" : "refused";
  }
}

export interface ContainerEngineQuestions {
  readonly docker: (context: ContainerEngineContext) => Promise<ContainerEngineAnswer>;
  readonly podman: (context: ContainerEngineContext) => Promise<ContainerEngineAnswer>;
}

export const CONTAINER_ENGINE_QUESTIONS: ContainerEngineQuestions = {
  docker: dockerAnswer,
  podman: podmanAnswer,
};

export interface ServedBackends {
  /** The backends without the engines that did not answer. */
  readonly availability: BackendAvailability;
  /** Every engine that was asked, in order, with its answer. */
  readonly engines: readonly {
    readonly engine: "docker" | "podman";
    readonly answer: ContainerEngineAnswer;
  }[];
}

/**
 * The host's backends for an execution-root step, without a container engine that does not answer.
 * Only an engine the selection would pick is asked, so a host that prefers another backend starts
 * nothing here.
 */
export async function servedBackends(
  installed: BackendAvailability,
  context: ContainerEngineContext,
  questions: ContainerEngineQuestions = CONTAINER_ENGINE_QUESTIONS,
): Promise<ServedBackends> {
  let availability = installed;
  const engines: { engine: "docker" | "podman"; answer: ContainerEngineAnswer }[] = [];
  for (;;) {
    const engine = selectedEngine(availability, context.platform);
    if (engine === undefined) return { availability, engines };
    const answer = await questions[engine](context); // NOSONAR typescript:S9382 -- the next engine is asked only when this one did not answer.
    engines.push({ engine, answer });
    if (answer === "answered") return { availability, engines };
    availability = { ...availability, [engine]: false };
  }
}

/** The container engine an execution-root step would run in, or undefined for any other backend. */
export function selectedEngine(
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): "docker" | "podman" | undefined {
  const backend = selectEnforcingBackend(platform, availability, "execution-root");
  if (backend === "container-docker") return "docker";
  return backend === "container-podman" ? "podman" : undefined;
}

/**
 * The backends the steps of a caller that pinned none select from: the host's own without an engine
 * that does not answer. Undefined when no container engine would be picked, so that such a host is
 * asked nothing and its caller waits for nothing.
 */
export function servedHostBackends(
  context: ContainerEngineContext & { readonly windowsAppContainer: boolean },
  questions: ContainerEngineQuestions = CONTAINER_ENGINE_QUESTIONS,
): Promise<ServedBackends> | undefined {
  const { processEnv, platform, windowsAppContainer } = context;
  const installed = { ...probeBackends(processEnv, platform), windowsAppContainer };
  if (selectedEngine(installed, platform) === undefined) return undefined;
  return servedBackends(installed, context, questions);
}
