import {
  ReadBuffer,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  type StdioServerParameters,
} from "@modelcontextprotocol/client/stdio";
import type { OwnedStdioLaunch } from "./owned-stdio.js";
import { ManagedMcpError } from "./definitions.js";

type Tree = ReturnType<NonNullable<OwnedStdioLaunch["startTree"]>>;
interface ParametersWithOwner extends StdioServerParameters {
  readonly launch: OwnedStdioLaunch;
  readonly admit: () => void;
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
  #job: StdioClientTransport | undefined;
  #tree: Tree | undefined;
  #closing: Promise<void> | undefined;
  #started = false;

  public constructor(public readonly _serverParams: ParametersWithOwner) {
    this.#frames = new ReadBuffer({ maxBufferSize: _serverParams.maxBufferSize });
  }

  public get pid(): number | null {
    return this.#job?.pid ?? null;
  }

  public get stderr(): null {
    return null;
  }

  public async start(): Promise<void> {
    if (this.#started || this.#closing) throw new ManagedMcpError("closed");
    this.#started = true;
    const { launch, admit } = this._serverParams;
    admit();
    if (launch.refused !== undefined && (await this.#startJob(launch.refused))) return;
    if (this.#closing) throw new ManagedMcpError("closed");
    admit();
    this.#startWorker();
  }

  async #startJob(refused: (error: unknown) => boolean): Promise<boolean> {
    const job = new StdioClientTransport(this._serverParams);
    this.#job = job;
    job.onmessage = (message): void => this.onmessage?.(message);
    job.onerror = (error): void => {
      if (job.pid !== null) this.onerror?.(error);
    };
    job.onclose = (): void => {
      if (this.#job === job) this.onclose?.();
    };
    try {
      await job.start();
      return true;
    } catch (error) {
      // A pipe or protocol error after creation can never retry a provider.
      if (job.pid !== null || this.#closing || !refused(error)) throw error;
      this.#job = undefined;
      return false;
    }
  }

  #startWorker(): void {
    const { launch, cwd } = this._serverParams;
    if (!launch.startTree) throw new ManagedMcpError("not-admitted");
    const args = launch.refused ? launch.args.slice(2) : launch.args;
    const tree = launch.startTree({ executable: process.execPath, args, env: launch.env, cwd });
    this.#tree = tree;
    tree.stderr.resume();
    tree.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
    tree.stdin.on("error", () => this.#failed());
    tree.stdout.on("error", () => this.#failed());
    tree.onTreeExit(() => {
      void this.close();
    });
  }

  #read(chunk: Buffer): void {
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
      this.#failed();
    }
  }

  #failed(): void {
    this.onerror?.(new ManagedMcpError("closed"));
    void this.close();
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    if (this.#job) return this.#job.send(message);
    const tree = this.#tree;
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

  async #disconnect(): Promise<void> {
    if (this.#job) return this.#job.close();
    const tree = this.#tree;
    if (!tree) return;
    try {
      // Keep the worker alive for the process table's last parent/creation-time snapshot.
      tree.terminate("graceful");
      const force = setTimeout(() => tree.terminate("force"), 5_000);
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
