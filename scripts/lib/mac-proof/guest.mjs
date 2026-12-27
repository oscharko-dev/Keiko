// The disposable VM of a Mac proof: a clone of the base VM, reached over SSH, removed afterwards
// (docs/qa/local-ci.md). The host drives every step and reads its exit status itself; nothing the
// guest writes says what was checked.

import { Buffer } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as pause } from "node:timers/promises";

/** A reason no answer about the check exists; never a failed check. */
export class NotCheckedError extends Error {}

const SSH_FAILED = 255;
const OUTPUT_LIMIT = 32 * 1024 * 1024;

/**
 * A local address of its own for every run, so that a VM another run left behind is never the one
 * that answers.
 */
export function macAddress(bytes = randomBytes(5)) {
  return ["5a", ...[...bytes].map((byte) => byte.toString(16).padStart(2, "0"))].join(":");
}

// Inside single quotes a shell takes every character literally, so a quote closes them, is escaped, and
// opens them again.
const ESCAPED_QUOTE = String.raw`'\''`;

export const quote = (value) => `'${String(value).replaceAll("'", ESCAPED_QUOTE)}'`;

// The lease file writes every byte without its leading zero.
const lease = (address) =>
  address
    .split(":")
    .map((part) => Number.parseInt(part, 16).toString(16))
    .join(":");

/** The newest address the Mac's DHCP server gave the VM, or undefined. */
export function leaseAddress(text, address) {
  const blocks = text
    .split("}")
    .filter((block) => block.includes(`hw_address=1,${lease(address)}\n`));
  const newest = blocks
    .map((block) => ({
      ip: /ip_address=([\d.]+)/u.exec(block)?.[1],
      at: Number.parseInt(/lease=0x([0-9a-f]+)/u.exec(block)?.[1] ?? "0", 16),
    }))
    .sort((left, right) => right.at - left.at)[0];
  return newest?.ip;
}

/** A log file; a full disk ends the log, never the run that has a VM to remove. */
function writer(file) {
  const stream = createWriteStream(file);
  stream.on("error", (error) => console.error(`run-mac-proof: ${file}: ${error.message}`));
  return stream;
}

/** The name of a clone's folder, by which a VM that is still running is recognized. */
export const CLONE = "keiko-proof-vm";

export class Guest {
  constructor({ tools, base, directory, sshKey, log = console.log }) {
    Object.assign(this, { tools, base, directory, sshKey, log });
    this.clone = join(directory, CLONE);
    this.lock = `${base}.lock`;
  }

  takeLock() {
    try {
      mkdirSync(this.lock);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new NotCheckedError(
        `another proof is running, or one left ${this.lock} behind; end its VM before removing it`,
      );
    }
    this.locked = true;
  }

  /** Clones the base VM and boots it. Only one can run: a Mac allows two macOS guests in all. */
  async start() {
    // Copying onto a folder that exists would boot what a run left there.
    if (existsSync(this.clone)) throw new NotCheckedError(`${this.clone} exists already`);
    this.takeLock();
    execFileSync(this.tools.cp, [...this.tools.cloneFlags, this.base, this.clone]);
    this.mac = macAddress();
    this.vm = spawn(this.tools.vmtool, ["run", this.clone], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, VM_MAC: this.mac },
    });
    // Before anything that can throw: `stop` must be able to wait for the VM's end.
    this.ended = new Promise((resolve) => {
      this.vm.once("exit", resolve);
      this.vm.once("error", () => {
        this.failed = true;
        // A program that never started reports no `exit`.
        if (this.vm.pid === undefined) resolve();
      });
    });
    writeFileSync(join(this.lock, "vm.pid"), `${String(this.vm.pid)}\n`);
    // Opened only once nothing before the pipes can throw, and closed when the VM's pipes are.
    const output = writer(join(this.directory, "vm.log"));
    this.vm.once("close", () => output.end());
    this.vm.stdout.pipe(output, { end: false });
    this.vm.stderr.pipe(output, { end: false });
    await this.waitUntilReady(Date.now() + this.tools.readyWithinMs);
  }

  async waitUntilReady(deadline) {
    while (Date.now() < deadline) {
      if (this.ran()) {
        throw new NotCheckedError("the VM ended while it was starting; see vm.log");
      }
      this.address = existsSync(this.tools.leases)
        ? leaseAddress(readFileSync(this.tools.leases, "utf8"), this.mac)
        : undefined;
      if (
        this.address !== undefined &&
        (await this.run("true", { timeoutMs: 20_000 })).code === 0 // NOSONAR javascript:S9382 -- one attempt after the other until the VM answers
      ) {
        return;
      }
      await pause(this.tools.pollMs); // NOSONAR javascript:S9382 -- the wait between two attempts
    }
    throw new NotCheckedError("the VM did not answer over SSH in time");
  }

  /** Whether the VM process is over, however it ended. */
  ran() {
    return this.failed === true || this.vm.exitCode !== null || this.vm.signalCode !== null;
  }

  sshArguments() {
    const options = [
      "BatchMode=yes",
      "ConnectTimeout=10",
      "StrictHostKeyChecking=accept-new",
      `UserKnownHostsFile=${join(this.directory, "known_hosts")}`,
      "ServerAliveInterval=30",
    ].flatMap((option) => ["-o", option]);
    // Nothing of this account's own SSH setup reaches a machine that runs the change's code.
    const own = ["-F", "/dev/null", "-a", "-x", "-o", "IdentitiesOnly=yes"];
    return [...own, "-i", this.sshKey, ...options, `ci@${this.address}`, "/bin/bash", "-s"];
  }

  /** Runs `script` in the guest; the answer is the exit status the host saw and the output. */
  run(script, { timeoutMs, logFile }) {
    return new Promise((resolve) => {
      const child = spawn(this.tools.ssh, this.sshArguments(), { stdio: ["pipe", "pipe", "pipe"] });
      const chunks = [];
      const output = logFile === undefined ? undefined : writer(logFile);
      let size = 0;
      let overflowed = false;
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk) => {
          size += chunk.length;
          if (size > OUTPUT_LIMIT) {
            overflowed = true;
            child.kill("SIGKILL");
            return;
          }
          chunks.push(chunk);
          output?.write(chunk);
        });
      }
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      const done = (code) => {
        clearTimeout(timer);
        output?.end();
        const text = Buffer.concat(chunks).toString();
        // An exit 0 that arrives after the time was up is no success of this run.
        const status = expired ? SSH_FAILED : (code ?? SSH_FAILED);
        resolve({ code: status, expired, overflowed, output: text });
      };
      child.once("error", () => done(SSH_FAILED));
      child.once("close", done);
      // A guest that ends early closes its input; the exit status says what happened.
      child.stdin.on("error", () => undefined);
      child.stdin.end(script);
    });
  }

  /** Ends the VM and removes its clone. Safe to call twice and after a failed start. */
  async stop() {
    if (this.vm !== undefined && !this.ran()) {
      this.vm.kill("SIGTERM");
      const forced = setTimeout(() => this.vm.kill("SIGKILL"), 30_000);
      await this.ended;
      clearTimeout(forced);
    }
    if (this.locked !== true) return;
    rmSync(this.clone, { recursive: true, force: true });
    rmSync(this.lock, { recursive: true, force: true });
    this.locked = false;
  }
}
