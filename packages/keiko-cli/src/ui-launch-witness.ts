// Windows only: how a second process proves that `<stateDir>/ui.pid` still names this launch of the
// UI, without starting a program (#4966). The proof used to need PowerShell to read the command
// line of that process. Where application control refuses PowerShell, `keiko stop` could then end
// nothing: the old server stayed, and the next `keiko start` refused to run beside it.
//
// The UI process holds a named pipe whose name carries its process id and its launch id. Windows
// removes the pipe with the process that holds it and never gives it to another one, so a connection
// proves both, also while that process is too busy to answer. Nothing is sent over it.
import { connect, createServer } from "node:net";

const WITNESS_TIMEOUT_MS = 1_000;

export function launchWitnessAddress(pid: number, launchId: string): string {
  return String.raw`\\.\pipe\keiko-ui-${String(pid)}-${launchId}`;
}

/** Holds the witness for the life of this process; it never keeps the process alive by itself. */
export function holdLaunchWitness(address: string, onUnavailable: () => void): () => void {
  const server = createServer((socket) => {
    socket.on("error", () => {
      socket.destroy();
    });
    socket.destroy();
  });
  // Without it `keiko stop` falls back to the process query and records which source it used.
  server.on("error", onUnavailable);
  server.listen(address).unref();
  return (): void => {
    server.close();
  };
}

/** Whether the process that holds `address` is alive. Any doubt is a no. */
export function launchWitnessHeld(
  address: string,
  timeoutMs = WITNESS_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(address);
    const settle = (held: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(held);
    };
    const timer = setTimeout(settle, timeoutMs, false);
    socket.once("connect", () => {
      settle(true);
    });
    socket.on("error", () => {
      settle(false);
    });
  });
}
