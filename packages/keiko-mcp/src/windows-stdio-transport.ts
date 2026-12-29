import {
  ReadBuffer,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import type { StdioServerParameters } from "@modelcontextprotocol/client/stdio";
import type { OwnedStdioLaunch } from "./owned-stdio.js";
import { ManagedMcpError } from "./definitions.js";

type Tree = ReturnType<NonNullable<OwnedStdioLaunch["startTree"]>>;
interface ParametersWithOwner extends StdioServerParameters {
  readonly launch: OwnedStdioLaunch;
  readonly admit: () => void;
  readonly reportFrameFailure: () => void;
  readonly cwd: string;
  readonly maxBufferSize: number;
}

/** The pinned SDK clones _serverParams for its disposable negotiation sibling and calls
 * _dispose on it. Both launches must have an independent lifetime, including on cancellation. */
export class WindowsStdioTransport implements Transport {
  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JSONRPCMessage) => void;
  readonly #frames: ReadBuffer;
  #job: ChildProcessWithoutNullStreams | undefined;
  #exited: Promise<void> | undefined;
  #tree: Tree | undefined;
  #closing: Promise<void> | undefined;
  #started = false;

  public constructor(public readonly _serverParams: ParametersWithOwner) {
    this.#frames = new ReadBuffer({ maxBufferSize: _serverParams.maxBufferSize });
  }

  public get tracked(): boolean {
    return this.#tree !== undefined;
  }

  public get pid(): number | null {
    return this.#job?.pid ?? null;
  }

  public readonly stderr = null;

  public async start(): Promise<void> {
    if (this.#started) throw new ManagedMcpError("closed");
    this.#assertOpen();
    this.#started = true;
    const { launch, admit } = this._serverParams;
    admit();
    if (launch.refused !== undefined && (await this.#startJob(launch.refused))) return;
    this.#assertOpen();
    admit();
    try {
      this.#startWorker();
    } catch {
      throw new ManagedMcpError("closed", undefined, "none", "spawn");
    }
  }

  #assertOpen(): void {
    if (this.#closing) throw new ManagedMcpError("closed");
  }

  async #startJob(refused: (error: unknown) => boolean): Promise<boolean> {
    const { command, args, env } = this._serverParams.launch;
    let job: ChildProcessWithoutNullStreams | undefined;
    try {
      job = spawn(command, args, {
        cwd: this._serverParams.cwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: "pipe",
      });
      this.#job = job;
      this.#exited = new Promise<void>((resolve) => {
        job?.once("exit", () => {
          resolve();
          this.#finish();
        });
      });
      job.on("error", () => {
        if (this.#job?.pid !== undefined) this.#failed();
      });
      // A refused Windows image can have allocated pipes. Their ENOTCONN can precede
      // the creation error. Only a created helper may own protocol streams.
      if (job.pid === undefined) {
        for (const pipe of job.stdio) pipe?.on("error", () => undefined);
        throw await new Promise<Error>((resolve) => {
          job?.once("error", resolve);
        });
      }
      this.#wire(job);
      await once(job, "spawn");
      return true;
    } catch (error) {
      // A pipe or protocol error after creation can never retry a provider.
      if (job?.pid !== undefined || this.#closing || !refused(error)) throw error;
      this.#job = undefined;
      return false;
    }
  }

  #startWorker(): void {
    const { launch, cwd } = this._serverParams;
    if (!launch.startTree) throw new ManagedMcpError("not-admitted");
    const args = launch.workerArgs ?? launch.args;
    const tree = launch.startTree({ executable: process.execPath, args, env: launch.env, cwd });
    this.#tree = tree;
    this.#wire(tree);
    tree.onTreeExit(() => {
      this.#finish();
    });
  }

  #wire(pipes: Pick<Tree, "stdin" | "stdout" | "stderr">): void {
    pipes.stderr.resume();
    pipes.stdout.on("data", (chunk: Buffer) => {
      this.#read(chunk);
    });
    const fail = (): void => {
      this.#failed();
    };
    pipes.stdin.on("error", fail);
    pipes.stdout.on("error", fail);
    pipes.stderr.on("error", fail);
  }

  #read(chunk: Buffer): void {
    if (this.#closing) return;
    try {
      this.#frames.append(chunk);
      for (
        let message = this.#frames.readMessage();
        message !== null;
        message = this.#frames.readMessage()
      ) {
        this.onmessage?.(message);
      }
    } catch {
      const { reportFrameFailure } = this._serverParams;
      reportFrameFailure();
      this.#failed();
    }
  }

  #finish(): void {
    if (this.#closing) return;
    void this.close().catch(() => this.onerror?.(new ManagedMcpError("closed")));
  }

  #failed(): void {
    if (this.#closing) return;
    this.onerror?.(new ManagedMcpError("closed"));
    this.#finish();
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    const tree = this.#tree ?? this.#job;
    if (!tree || this.#closing) throw new ManagedMcpError("closed");
    await new Promise<void>((resolve, reject) => {
      tree.stdin.write(serializeMessage(message), (error) => {
        if (error) reject(new ManagedMcpError("closed"));
        else resolve();
      });
    });
  }

  public _dispose(): Promise<void> {
    return this.close();
  }

  public close(): Promise<void> {
    this.#closing ??= Promise.resolve().then(() => this.#disconnect());
    return this.#closing;
  }

  async #stopJob(job: ChildProcessWithoutNullStreams): Promise<void> {
    if (job.pid === undefined || job.exitCode !== null || job.signalCode !== null) return;
    const timeout = AbortSignal.timeout(5000);
    try {
      if (!job.kill("SIGKILL")) throw new ManagedMcpError("closed");
      await Promise.race([this.#exited, once(timeout, "abort")]);
      timeout.throwIfAborted();
    } catch {
      job.unref();
      this.onerror?.(new ManagedMcpError("closed"));
      throw new ManagedMcpError("closed");
    }
  }

  async #disconnect(): Promise<void> {
    const job = this.#job;
    if (job) {
      try {
        await this.#stopJob(job);
      } finally {
        job.stdin.destroy();
        job.stdout.destroy();
        job.stderr.destroy();
        this.onclose?.();
      }
      return;
    }
    const tree = this.#tree;
    if (!tree) return;
    try {
      // Keep the worker alive for the process table's last parent/creation-time snapshot.
      tree.terminate("graceful");
      const force = setTimeout(() => {
        tree.terminate("force");
      }, 5_000);
      try {
        await tree.reconcile();
      } finally {
        clearTimeout(force);
      }
    } finally {
      tree.stdin.destroy();
      tree.stdout.destroy();
      tree.stderr.destroy();
      this.#frames.clear();
      this.onclose?.();
    }
  }
}
