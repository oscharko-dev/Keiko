import {
  constrainedInputLine,
  CONSTRAINED_TEXT_FUNCTIONS,
  runBoundedPowerShellProgramAsync,
  windowsModuleImport,
} from "./windows-powershell-program.js";
import { windowsDescriptorFromSddl } from "./windows-sddl.js";
import { appContainerDirectoryReadGranted } from "./windows-security-descriptor.js";
import { resolveWindowsPowerShellExecutable } from "./windows-system-directory.js";

const SOURCE = String.raw`$index = 0
foreach ($line in $input) {
  try {
    $path = decode $line
    $sddl = (Microsoft.PowerShell.Security\Get-Acl -LiteralPath $path -ErrorAction Stop).Sddl -replace '[^ -~]', '?'
    emit "S|$index" $sddl
  } catch { 'E|'+$index }
  $index++
}`;
const PREPARATION = windowsModuleImport("Microsoft.PowerShell.Security");
const MAX_OUTPUT_BYTES = 1024 * 1024;

interface AppContainerDirectoryAccess {
  readonly readable: ReadonlySet<string>;
  readonly unavailableCount: number;
}

/** Read one batch using inbox PowerShell under AppLocker. The launch owns failure evidence. */
export async function readAppContainerDirectories(
  paths: readonly string[],
  signal: AbortSignal,
): Promise<AppContainerDirectoryAccess> {
  signal.throwIfAborted();
  if (process.platform !== "win32" || paths.length === 0) {
    return { readable: new Set(), unavailableCount: paths.length };
  }
  const input = paths.map(constrainedInputLine).join("");
  const result = await runBoundedPowerShellProgramAsync(
    {
      program: "appcontainer-directory-read",
      executable: resolveWindowsPowerShellExecutable(),
      source: `${CONSTRAINED_TEXT_FUNCTIONS}\n${SOURCE}`,
      input,
      preparation: PREPARATION,
      workTimeoutMs: 10_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      constrained: () => ({
        source: SOURCE,
        preparation: PREPARATION,
        input,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      }),
    },
    signal,
  );
  if (result.status !== 0 || !result.started || result.error !== undefined) {
    throw new Error("appcontainer-directory-read-unavailable");
  }
  return appContainerReadablePaths(paths, result.stdout);
}

function parseAclRows(
  output: string,
  count: number,
): {
  readonly descriptors: ReadonlyMap<number, string>;
  readonly failed: ReadonlySet<number>;
} {
  const descriptors = new Map<number, string>();
  const failed = new Set<number>();
  for (const line of output.trimEnd().split(/\r?\n/u)) {
    const success = /^S\|(\d+)\|([^\r\n]+)$/u.exec(line);
    const failure = /^E\|(\d+)$/u.exec(line);
    const key = Number(success?.[1] ?? failure?.[1]);
    if (!Number.isSafeInteger(key) || key >= count) {
      throw new Error("appcontainer-directory-read-invalid-output");
    }
    const part = success?.[2];
    if (part === undefined) failed.add(key);
    else descriptors.set(key, `${descriptors.get(key) ?? ""}${part}`);
  }
  return { descriptors, failed };
}

function appContainerReadablePaths(
  paths: readonly string[],
  output: string,
): AppContainerDirectoryAccess {
  const { descriptors, failed } = parseAclRows(output, paths.length);
  const readable = new Set<string>();
  let unavailableCount = 0;
  for (const [index, path] of paths.entries()) {
    const text = descriptors.get(index);
    const descriptor = text === undefined ? undefined : windowsDescriptorFromSddl(text);
    if (failed.has(index) || descriptor === undefined) unavailableCount++;
    else if (appContainerDirectoryReadGranted(descriptor)) readable.add(path);
  }
  return { readable, unavailableCount };
}
