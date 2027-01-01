import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { ripgrepRuntimeApproval } from "../../../packages/keiko-server/dist/coding-runtime/ripgrepRuntime.js";
import { createHash } from "node:crypto";

// The VM owner prepares the rule set. Merely failing to start a program cannot
// distinguish a broken executable from an application-control refusal.
export function classifyRules(lane, conditions) {
  if (lane === "plain" || lane === "upgrade") {
    if (conditions !== "no-rules") throw new Error("baseline rules");
    return;
  }
  if (!["helper", "ripgrep"].includes(lane) || conditions !== "enforced")
    throw new Error("enforcement unavailable");
}
function ps(command, variables = {}) {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + command,
    ],
    { encoding: "utf8", env: { ...process.env, ...variables } },
  ).trim();
}

function policyState(io) {
  const rules = io.ps("Get-AppLockerPolicy -Effective -Xml");
  if (!rules.includes("<AppLockerPolicy")) throw new Error("policy unavailable");
  if (!/<[^>]+Rule\s/iu.test(rules)) return "no-rules";
  if (
    /<RuleCollection[^>]*Type="Exe"[^>]*EnforcementMode="Enabled"|<RuleCollection[^>]*EnforcementMode="Enabled"[^>]*Type="Exe"/u.test(
      rules,
    ) &&
    io.ps("(Get-Service AppIDSvc).Status") === "Running"
  )
    return "enforced";
  return "unverified";
}

// The lab's rule has to block the file the candidate installed. A copy somewhere else proves
// nothing: a path rule can refuse the copy and let the installed file run.
export function observeRules(lane, expected, machine = {}) {
  const io = { ps, spawn: spawnSync, env: process.env, ...machine };
  const conditions = policyState(io);
  classifyRules(lane, conditions);
  if (conditions === "no-rules") return { conditions };
  return verifyDenial(lane === "helper", expected, conditions, io);
}

function installedDigests({
  installed,
  helperDigest,
  ripgrepDigest = ripgrepRuntimeApproval("win32-x64").binarySha256,
}) {
  const files = {
    helper: join(installed, "runtime", "native", "keiko-runtime-supervisor.exe"),
    ripgrep: join(installed, "runtime", "native", "rg.exe"),
  };
  const approved = { helper: helperDigest, ripgrep: ripgrepDigest };
  const digests = {};
  for (const [name, file] of Object.entries(files)) {
    digests[name] = existsSync(file)
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : undefined;
    if (digests[name] !== approved[name]) throw new Error("installed executable mismatch");
  }
  return { files, digests };
}

// Event paths carry AppLocker's own variables, in upper case.
function eventPath(value, env) {
  const roots = {
    "%OSDRIVE%": env.SystemDrive,
    "%WINDIR%": env.SystemRoot,
    "%PROGRAMFILES%": env.ProgramFiles,
  };
  return String(value)
    .replace(/^%[A-Z0-9]+%/iu, (name) => roots[name.toUpperCase()] ?? name)
    .toUpperCase();
}

const BLOCK_EVENTS = [
  "$since=[datetime]::Parse($env:CW38_SINCE,$null,'RoundtripKind').ToLocalTime()",
  "Start-Sleep -Seconds 2",
  "$paths=@()",
  "try { $paths=@(Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-AppLocker/EXE and DLL';Id=8004;StartTime=$since} | ForEach-Object { $data=([xml]$_.ToXml()).Event.UserData.RuleAndFileData; if ($data.FullFilePath) { $data.FullFilePath } else { $data.FilePath } }) } catch { if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $paths='unreadable' } }",
  "ConvertTo-Json -Compress -InputObject $paths",
].join("; ");

function proveBlock(file, io) {
  const decision = io.ps(
    "$p=Get-AppLockerPolicy -Effective; ($p | Test-AppLockerPolicy -Path $env:CW38_FILE -User (whoami.exe)).PolicyDecision",
    { CW38_FILE: file },
  );
  if (!["Denied", "DeniedByDefault"].includes(decision)) throw new Error("rule did not deny");
  const since = new Date().toISOString();
  const probe = io.spawn(file, ["--version"], { stdio: "ignore", timeout: 30_000 });
  if (!["EACCES", "EPERM", "UNKNOWN"].includes(probe.error?.code))
    throw new Error("execution refusal missing");
  const answer = JSON.parse(io.ps(BLOCK_EVENTS, { CW38_SINCE: since }) || "[]");
  if (answer === "unreadable") throw new Error("block log unreadable");
  const blocked = [answer].flat();
  if (!blocked.some((path) => eventPath(path, io.env) === file.toUpperCase()))
    throw new Error("block event missing");
  return { decision, refusal: probe.error.code };
}

function verifyDenial(helper, expected, conditions, io) {
  const { files, digests } = installedDigests(expected);
  const file = realpathSync.native(helper ? files.helper : files.ripgrep);
  const { decision, refusal } = proveBlock(file, io);
  return {
    conditions,
    decision,
    program: basename(file),
    installed: digests,
    event: 8004,
    refusal,
  };
}
