import { existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export function validateHost(host, scenario) {
  const ordinary = host.account === "standard";
  const filtered = host.account === "filtered-admin" && host.adminOptIn === true;
  if (host.elevated !== false || !(ordinary || filtered)) throw new Error("account");
  if (![5, 7].includes(host.shell)) throw new Error("shell");
  checkPolicy(host, scenario);
}
function checkPolicy(host, scenario) {
  if (scenario === "Undefined") {
    const scopes = [host.machine, host.user, host.process, host.currentUser, host.localMachine];
    if (
      scopes.some((scope) => scope !== "Undefined") ||
      !["Restricted", "RemoteSigned"].includes(host.effective)
    )
      throw new Error("default-policy");
  } else if (
    scenario !== "AllSigned" ||
    host.machine !== "AllSigned" ||
    host.effective !== "AllSigned"
  ) {
    throw new Error("company-policy");
  }
}

function inspect(exe, expression) {
  return execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", expression], {
    encoding: "utf8",
  }).trim();
}

export function accountType(groups) {
  if (!/\bS-1-5-32-545\b/u.test(groups)) throw new Error("missing Users token");
  return /\bS-1-5-32-544\b/u.test(groups) ? "filtered-admin" : "standard";
}

// The account SID and user name never enter the receipt. A filtered administrator has
// the group SID marked deny-only and a medium integrity token. Elevated tokens fail.
export function inspectHost(adminOptIn, shell) {
  const whoami = join(process.env.SystemRoot, "System32", "whoami.exe");
  const groups = execFileSync(whoami, ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8" });
  const exe = shell === 7 ? "pwsh.exe" : "powershell.exe";
  if (
    shell === 5 &&
    (process.env.PATH ?? "").split(";").some((part) => part && existsSync(join(part, "pwsh.exe")))
  )
    throw new Error("pwsh installed, select --pwsh7");
  const read = (scope) => inspect(exe, "Get-ExecutionPolicy" + (scope ? " -Scope " + scope : ""));
  return {
    account: accountType(groups),
    isAdminMember: accountType(groups) === "filtered-admin",
    integrity: /\bS-1-16-8192\b/u.test(groups) ? "medium" : "other",
    elevated:
      inspect(
        "powershell.exe",
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
      ) !== "False" ||
      !/\bS-1-16-8192\b/u.test(groups) ||
      /\bS-1-16-(?:12288|16384)\b/u.test(groups),
    adminOptIn,
    machine: read("MachinePolicy"),
    user: read("UserPolicy"),
    process: read("Process"),
    currentUser: read("CurrentUser"),
    localMachine: read("LocalMachine"),
    effective: read(),
    // SECURITY-SHELL-OK: the PowerShell major version of the host, not a spawn option.
    shell: Number(inspect(exe, "$PSVersionTable.PSVersion.Major")),
  };
}
