// Sixth probe: which question about a folder's owner and permissions looks at the folder itself, and
// which one follows a link in its place? Usage: node probe-6.mjs <output.json>. Plain Node, no Keiko code.
// It creates one folder below the profile, changes only what is in it and removes it again.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { win32 } from "node:path";

const results = {};
const began = Date.now();
const system = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, SystemDrive: "C:" };
const clean = (text) => String(text ?? "").replaceAll("\0", "").trim().slice(0, 1500);
const run = (command, args, options = {}) => {
  const at = Date.now();
  const got = spawnSync(command, args, { env, encoding: "utf8", timeout: 60000, windowsHide: true, ...options });
  return { ms: Date.now() - at, status: got.status, error: got.error?.code, out: clean(got.stdout), err: clean(got.stderr).slice(0, 600) };
};
const powershell = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
const HEAD = [
  "$PSModuleAutoLoadingPreference = 'None'", "$ProgressPreference = 'SilentlyContinue'",
  'Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop',
  'Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop',
].join("\n");
const ps = (source, options) => run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`${HEAD}\n${source}`, "utf16le").toString("base64")], options);
const step = (name, work) => { try { results[name] = work(); } catch (error) { results[name] = `threw ${error?.code ?? error?.name}: ${error?.message}`; } };
const code = (work) => { try { work(); return "done"; } catch (error) { return error.code ?? error.name; } };
const icacls = win32.join(system, "icacls.exe");
const cmd = win32.join(system, "cmd.exe");
const seen = (path) => { const at = lstatSync(path, { bigint: true }); return { link: at.isSymbolicLink(), folder: at.isDirectory(), ino: String(at.ino) }; };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const root = mkdtempSync(win32.join(homedir(), "keiko-probe-"));
const holders = [];
try {
  results.mode = ps("$ExecutionContext.SessionState.LanguageMode").out;
  // Two folders that are easy to tell apart: only `target` names Everyone (WD) with read.
  const target = win32.join(root, "target");
  const place = win32.join(root, "place");
  mkdirSync(target); mkdirSync(place);
  writeFileSync(win32.join(target, "x.json"), "{}");
  step("mark the target", () => [run(icacls, [target, "/grant", "*S-1-1-0:(RX)"]).status, run(icacls, [win32.join(target, "x.json"), "/grant", "*S-1-1-0:(RX)"]).status]);
  const byLetter = win32.join(place, "by-letter");
  const byVolume = win32.join(place, "by-volume");
  step("junction by letter", () => { symlinkSync(target, byLetter, "junction"); return "made"; });
  const volume = run(win32.join(system, "mountvol.exe"), ["C:\\", "/L"]).out;
  results["volume name"] = /^\\\\\?\\Volume\{[^}]+\}\\$/u.test(volume) ? "read" : volume;
  step("junction by volume", () => run(cmd, ["/d", "/s", "/c", `"mklink /J "${byVolume}" "${volume}${target.slice(3)}""`], { windowsVerbatimArguments: true }));
  const link = win32.join(place, "file-link.json");
  step("file link", () => code(() => symlinkSync(win32.join(target, "x.json"), link, "file")));
  step("Node: real target", () => seen(target));
  step("Node: by letter", () => ({ ...seen(byLetter), resolved: realpathSync.native(byLetter) === target }));
  step("Node: by volume", () => ({ ...seen(byVolume), resolved: realpathSync.native(byVolume) }));
  // `names Everyone` = the question went through the link to the target.
  const follows = (answer, text = answer.out) => ({ ...answer, followed: /;;;WD\)|S-1-1-0/u.test(text) });
  for (const [name, path] of [["target itself", target], ["by letter", byLetter], ["by volume", byVolume], ["file link", link]]) {
    if (results["file link"] !== "done" && path === link) continue;
    const quoted = `'${path}'`;
    step(`Get-Acl: ${name}`, () => follows(ps(`(Microsoft.PowerShell.Security\\Get-Acl -LiteralPath ${quoted} -ErrorAction Stop).Sddl`)));
    step(`Get-Item attributes: ${name}`, () => ps(`[int](Microsoft.PowerShell.Management\\Get-Item -LiteralPath ${quoted} -Force).Attributes`));
    step(`WMI descriptor: ${name}`, () => {
      return follows(ps([
        `$r = Microsoft.PowerShell.Management\\Invoke-WmiMethod -Path "Win32_LogicalFileSecuritySetting.Path='${path.replaceAll("\\", "\\\\")}'" -Name GetSecurityDescriptor -ErrorAction Stop`,
        "'code=' + $r.ReturnValue", "$d = $r.Descriptor", "'owner=' + $d.Owner.SIDString + ' flags=' + $d.ControlFlags",
        "$d.DACL | ForEach-Object { 'ace=' + $_.AceType + '|' + $_.AceFlags + '|' + $_.AccessMask + '|' + $_.Trustee.SIDString }",
      ].join("\n")));
    });
    const saved = win32.join(root, "saved.txt");
    for (const flags of [[], ["/L"]]) {
      step(`icacls save ${flags.join("")}: ${name}`, () => {
        rmSync(saved, { force: true });
        const answer = run(icacls, [path, "/save", saved, ...flags]);
        const text = readFileSync(saved, "utf16le").replace(/^\uFEFF/u, "");
        return { ...follows(answer, text), text: text.slice(0, 700) };
      });
    }
    step(`dir /q: ${name}`, () => run(cmd, ["/d", "/s", "/c", `"dir /q /a "${win32.dirname(path)}""`], { windowsVerbatimArguments: true }).status);
  }
  // Can a folder be renamed while it is the working folder of a process? And while a child is?
  const busy = win32.join(root, "busy");
  const inside = win32.join(busy, "inside");
  mkdirSync(inside, { recursive: true });
  const holder = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 30"], { cwd: inside, env, stdio: "ignore", windowsHide: true });
  holders.push(holder);
  await wait(1500);
  results["working folder of a process"] = {
    itself: code(() => { renameSync(inside, `${inside}-away`); renameSync(`${inside}-away`, inside); }),
    above: code(() => { renameSync(busy, `${busy}-away`); renameSync(`${busy}-away`, busy); }),
    removed: code(() => { rmdirSync(inside); mkdirSync(inside); }),
  };
  // The signed-in user's registry hive is open the whole session: it holds the profile folder.
  const profile = userInfo().homedir;
  results["profile folder"] = {
    sameAsHomedir: profile === homedir(), underUsers: win32.dirname(profile),
    hive: code(() => closeSync(openSync(win32.join(profile, "NTUSER.DAT"), "r"))),
  };
  // Can an empty folder become a junction in place, while Node holds it open, and keep its file id?
  if (results.mode === "FullLanguage") {
    const empty = win32.join(root, "empty");
    mkdirSync(empty);
    const before = seen(empty);
    const held = openSync(empty, "r");
    const source = `Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition @'
using System; using System.IO; using System.Text; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class J {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr x, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle h, uint c, byte[] i, int n, IntPtr o, int m, out int r, IntPtr v);
  public static int Set(string path, string to) {
    byte[] t = Encoding.Unicode.GetBytes("\\\\??\\\\" + to); byte[] b = new byte[20 + t.Length + 0];
    b = new byte[16 + t.Length + 4];
    BitConverter.GetBytes(0xA0000003u).CopyTo(b, 0); BitConverter.GetBytes((ushort)(b.Length - 8)).CopyTo(b, 4);
    BitConverter.GetBytes((ushort)t.Length).CopyTo(b, 10); BitConverter.GetBytes((ushort)(t.Length + 2)).CopyTo(b, 12); t.CopyTo(b, 16);
    int r; using (var h = CreateFileW(path, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid) return Marshal.GetLastWin32Error();
      return DeviceIoControl(h, 0x900A4, b, b.Length, IntPtr.Zero, 0, out r, IntPtr.Zero) ? 0 : Marshal.GetLastWin32Error(); } }
}
'@
[J]::Set('${empty}', '${target}')`;
    const converted = run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], { env: process.env });
    results["convert a held empty folder"] = { converted, before, after: seen(empty) };
    closeSync(held);
    results["Get-Acl: converted"] = follows(ps(`(Microsoft.PowerShell.Security\\Get-Acl -LiteralPath '${empty}').Sddl`));
  }
} catch (error) {
  results.stopped = `${error?.name}: ${error?.message}`;
} finally {
  for (const holder of holders) holder.kill();
  await wait(500);
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (error) { results.cleanup = error.code; }
}
results.totalMs = Date.now() - began;
const text = JSON.stringify(results, null, 2);
writeFileSync(process.argv[2], `${text}\n`);
console.log(text);
