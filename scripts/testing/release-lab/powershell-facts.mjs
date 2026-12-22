// Read-only probe: which facts Windows PowerShell 5.1 gives a program under script rules.
// Usage: node probe.mjs <output.json>. Writes one temporary folder below the profile and removes it.
// It changes no permission outside that folder and prints no secret; SIDs belong to the lab account.
import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { win32 } from "node:path";

const root = process.env.SystemRoot ?? String.raw`C:\Windows`;
const powershell = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const env = {
  SystemRoot: root,
  WINDIR: root,
  SystemDrive: root.slice(0, 2),
  PATH: win32.join(root, "System32"),
  PSModulePath: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "Modules"),
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
};
const codes = (text) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)).join(",");
const DECODE = "function text($l) { -join ($l -split ',' | ForEach-Object { [char][int]$_ }) }\n";

const results = {};
function ask(name, source, input = "") {
  const began = Date.now();
  const run = spawnSync(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(DECODE + source, "utf16le").toString("base64"),
    ],
    { env, input, encoding: "utf8", timeout: 90_000, windowsHide: true },
  );
  results[name] = {
    ms: Date.now() - began,
    status: run.status,
    error: run.error?.code,
    stdout: run.stdout,
    stderr: (run.stderr ?? "").slice(0, 1500),
  };
}

const profile = win32.normalize(userInfo().homedir);
const folder = mkdtempSync(win32.join(profile, "keiko-probe-"));
try {
  // Not ASCII, and a bracket that is a wildcard for some cmdlets.
  const inner = win32.join(folder, "Müller [1] 日本");
  mkdirSync(inner);
  const file = win32.join(inner, "private.txt");
  writeFileSync(file, "probe");
  const chain = [];
  for (let at = file; ; at = win32.dirname(at)) {
    chain.unshift(at);
    if (win32.dirname(at) === at) break;
  }
  const lines = chain.map((path) => `${codes(path)}\n`).join("");
  const drive = win32.parse(profile).root.slice(0, 2);
  const sid = "'\"(S-1-[0-9-]+)\"$'";

  ask(
    "language",
    "'' + $ExecutionContext.SessionState.LanguageMode + ' ' + $PSVersionTable.PSVersion",
  );
  ask("console-write", "[Console]::Out.Write('written')");
  ask("convert", "[Convert]::FromBase64String('AAAA').Length");
  ask("input", "foreach ($line in $input) { '[' + $line + ']' }", "a\n\nb\n");
  ask("long-line", "'x' * 3000");
  ask(
    "whoami",
    `$r = & "$env:SystemRoot\\System32\\whoami.exe" /user /fo csv /nh; if ("$r" -match ${sid}) { $Matches[1] }`,
  );
  ask(
    "facts",
    "$i = 0\nforeach ($line in $input) { try { $p = text $line; $a = (Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl; $f = Get-Item -LiteralPath $p -Force -ErrorAction Stop; 'F|' + $i + '|' + [int]$f.Attributes + '|' + $a } catch { 'E|' + $i + '|' + $_.FullyQualifiedErrorId }; $i += 1 }",
    lines,
  );
  // Works in full language mode only: the same descriptors in both notations.
  ask(
    "descriptors",
    "foreach ($line in $input) { $a = Get-Acl -LiteralPath (text $line); $a.Sddl + '|' + [Convert]::ToBase64String($a.GetSecurityDescriptorBinaryForm()) }",
    `${lines}${codes(root)}\n${codes(win32.join(root, "System32", "whoami.exe"))}\n${codes(process.env.ProgramData ?? root)}\n${codes(process.env.TEMP ?? root)}\n`,
  );
  ask(
    "acl-missing",
    "try { (Get-Acl -LiteralPath 'C:\\keiko-does-not-exist' -ErrorAction Stop).Sddl } catch { 'refused' }",
  );
  ask(
    "logical-disk",
    `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'" -ErrorAction Stop).DriveType`,
  );
  ask(
    "logical-disks",
    "Get-CimInstance Win32_LogicalDisk -ErrorAction Stop | ForEach-Object { $_.DeviceID + ' ' + $_.DriveType + ' ' + $_.FileSystem }",
  );
  ask(
    "volume-cim",
    "Get-CimInstance Win32_Volume -ErrorAction Stop | ForEach-Object { '' + $_.DriveType + ' ' + $_.SerialNumber + ' ' + ($_.Name -replace '[^\\\\:A-Z{}?a-z0-9-]', '_') }",
  );
  ask(
    "volume-file",
    "foreach ($line in $input) { $p = text $line; $v = Get-Volume -FilePath $p -ErrorAction Stop; '' + $v.DriveType + ' ' + $v.DriveLetter }",
    `${codes(file)}\n`,
  );
  ask(
    "command-line",
    "foreach ($line in $input) { $c = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$line) -ErrorAction Stop).CommandLine; ([int[]][char[]]$c) -join ',' }",
    `${process.pid}\n`,
  );
  const decoded = (results["command-line"].stdout ?? "").trim();
  results["command-line"].text = decoded
    .replaceAll(/\r?\n/gu, "")
    .split(",")
    .map((code) => String.fromCharCode(Number(code)))
    .join("");
  results.node = chain.map((path) => {
    const facts = lstatSync(path, { bigint: true });
    return {
      path: path.replace(profile, "<profile>"),
      dev: String(facts.dev),
      ino: String(facts.ino),
      links: String(facts.nlink),
      directory: facts.isDirectory(),
      link: facts.isSymbolicLink(),
      final: realpathSync.native(path) === path,
    };
  });
} finally {
  rmSync(folder, { recursive: true, force: true });
}
writeFileSync(process.argv[2], `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify(results, null, 2));
