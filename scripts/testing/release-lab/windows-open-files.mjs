// Which programs keep a file below a folder open, as Windows itself tells it. A file that stays open
// after a run is what a person cannot see and what only a restart of the computer clears.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { labPowerShell } from "./customer-processes.mjs";

const MOST_FILES = 400;

const PROGRAM = `
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class OpenFiles {
  [StructLayout(LayoutKind.Sequential)] struct Unique { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Info {
    public Unique Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public int Type; public uint Status; public uint Session; [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint files, string[] names, uint apps, IntPtr list, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] Info[] infos, ref uint reasons);
  public static string Of(string[] files) {
    uint session; int code = RmStartSession(out session, 0, new StringBuilder(40));
    if (code != 0) return "error " + code;
    try {
      code = RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, null);
      if (code != 0) return "error " + code;
      uint needed = 0, count = 64, reasons = 0; var infos = new Info[count];
      code = RmGetList(session, out needed, ref count, infos, ref reasons);
      if (code != 0) return "error " + code;
      var ids = new List<string>();
      for (int i = 0; i < count; i++) ids.Add(infos[i].Process.Id.ToString());
      return "open " + string.Join(",", ids);
    } finally { RmEndSession(session); }
  }
}
'@
$files = [Console]::In.ReadToEnd() -split "\\n" | Where-Object { $_ }
[OpenFiles]::Of([string[]]$files)
`;

const filesBelow = (folder) =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        // The databases first, because Windows answers only for a limited number of files.
        .toSorted((left, right) => Number(right.includes(".db")) - Number(left.includes(".db")))
        .slice(0, MOST_FILES)
    : [];

/** The numbers of the programs, or `undefined` where Windows did not answer. */
export function holdersOf(folder) {
  const files = filesBelow(folder);
  if (files.length === 0) return [];
  const script = Buffer.from(PROGRAM, "utf16le").toString("base64");
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", script];
  const said = execFileSync(labPowerShell(), args, {
    ...{ encoding: "utf8", input: files.join("\n"), timeout: 60_000, windowsHide: true },
    stdio: ["pipe", "pipe", "ignore"],
  });
  return parseHolders(said);
}

export function parseHolders(said) {
  const match = /^open ([\d,]*)\s*$/mu.exec(said);
  return match === null ? undefined : match[1].split(",").filter(Boolean).map(Number);
}
