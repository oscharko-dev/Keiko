// Epic #1941 — static native-dialog platform scripts (ADR-0118 D3).
//
// Both scripts are DETERMINISTIC CONSTANTS embedded in TypeScript (not packaged files) so the npm
// artifact needs no extra assets and the executed program can never drift from what this module
// was reviewed with. User-controlled values NEVER appear in the script text: the adapter passes
// them on stdin (macOS: UTF-8 JSON; Windows: base64-wrapped UTF-8 JSON, which keeps the stdin
// bytes ASCII-only and independent of the console input codepage).
//
// Output contract for both scripts — exactly one JSON object on stdout:
//   { "cancelled": boolean, "paths": string[] }
// User cancellation exits 0 with `cancelled: true`. Real failures exit non-zero with a message on
// stderr; the adapter treats stderr as confidential and never forwards it to the browser.

import { NO_POWERSHELL_MODULE_SEARCH, windowsModuleImport } from "@oscharko-dev/keiko-security";

// macOS: executed as `/usr/bin/osascript -l JavaScript -e <script>` (JXA). `choose file` /
// `choose folder` are StandardAdditions user-interaction primitives — they require no TCC
// automation grant because no Apple events target another application.
//
// osascript is a background-only process. On current macOS (seen on 27) its `activate()` no longer
// brings it to the front, so the dialog was drawn but never became the key window: its default button stayed
// grey and clicks in it did not select anything. The script therefore registers the process as an
// accessory application (no Dock icon) and activates it itself, then still calls the legacy
// `app.activate()`, before it opens the dialog. That is the exact sequence the foreground
// measurement brought to the front on macOS 27.0.1; `app.activate()` alone stayed behind. It
// reports in `activeAtClose` whether it was the active application at the moment the dialog
// returned — a post-close sample, not the panel's key state while it was open (the blocking
// dialog call leaves no point to sample that, and macOS activates the helper only once its window
// exists). A failed sample omits the key, which reads as unknown. It reports each activation call
// on its own, as a request and not as an observed activation (macOS activates asynchronously):
// `activationRequest` for the AppKit calls — "requested" (accessory policy set, activation
// requested), "policy-refused" (macOS refused the accessory policy; activation still requested)
// or "failed" (the AppKit calls threw) — and `legacyActivation` for `app.activate()` — "returned"
// or "failed". The dialog opens in every case.
export const MACOS_NATIVE_FILE_DIALOG_SCRIPT = `
function activeAtClose() {
  try {
    return $.NSRunningApplication.currentApplication.active === true;
  } catch (sampleError) {
    return undefined;
  }
}

function requestActivation() {
  try {
    const nsApp = $.NSApplication.sharedApplication;
    const policySet = nsApp.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    nsApp.activateIgnoringOtherApps(true);
    return policySet ? "requested" : "policy-refused";
  } catch (nativeError) {
    return "failed";
  }
}

function legacyActivation(app) {
  try {
    app.activate();
    return "returned";
  } catch (legacyError) {
    return "failed";
  }
}

function cancelledResult(activationRequest, legacyActivationResult, timing) {
  return JSON.stringify({
    cancelled: true,
    paths: [],
    activeAtClose: activeAtClose(),
    activationRequest: activationRequest,
    legacyActivation: legacyActivationResult,
    timing: timing,
  });
}

function run() {
  const started = Date.now();
  ObjC.import("Foundation");
  ObjC.import("AppKit");
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const stdinData = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const stdinText = $.NSString.alloc.initWithDataEncoding(stdinData, $.NSUTF8StringEncoding).js;
  const config = JSON.parse(stdinText);
  const options = {};
  if (typeof config.title === "string" && config.title.length > 0) {
    options.withPrompt = config.title;
  }
  if (typeof config.defaultPath === "string" && config.defaultPath.length > 0) {
    options.defaultLocation = Path(config.defaultPath);
  }
  if (
    config.mode !== "open-directory" &&
    Array.isArray(config.extensions) &&
    config.extensions.length > 0
  ) {
    options.ofType = config.extensions;
  }
  // Bring the dialog forward as the key window. An activation request that fails never fails the
  // selection itself; it is reported with the result.
  const activationRequest = requestActivation();
  const legacyActivationResult = legacyActivation(app);
  const timing = [started, Date.now()];
  try {
    let picked;
    if (config.mode === "open-directory") {
      picked = [app.chooseFolder(options)];
    } else if (config.mode === "open-files") {
      options.multipleSelectionsAllowed = true;
      picked = app.chooseFile(options);
    } else {
      picked = [app.chooseFile(options)];
    }
    const list = Array.isArray(picked) ? picked : [picked];
    const paths = list.map(function (item) {
      return item.toString();
    });
    return JSON.stringify({
      cancelled: false,
      paths: paths,
      activeAtClose: activeAtClose(),
      activationRequest: activationRequest,
      legacyActivation: legacyActivationResult,
      timing: timing,
    });
  } catch (error) {
    // -128 is the AppleScript "User canceled" error: a normal outcome, not a failure.
    if (error && error.errorNumber === -128) {
      return cancelledResult(activationRequest, legacyActivationResult, timing);
    }
    throw error;
  }
}
`;

// Windows: executed as `powershell.exe -NoProfile -STA -EncodedCommand <base64(utf16le(script))>`.
// File modes use System.Windows.Forms.OpenFileDialog (needs STA). The folder mode uses the modern
// Explorer Common Item Dialog (IFileOpenDialog, FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM) — all COM
// marshalling lives in the embedded C# helper compiled via Add-Type, so PowerShell itself only
// hosts stdin/stdout and never touches [ref] interop. Both modes anchor the dialog to an invisible
// top-most owner window (New-DialogOwner) so it opens in front of the browser rather than behind
// it — the folder Common Item Dialog receives that owner's handle for IFileOpenDialog::Show.
//
// ConvertTo-Json on Windows PowerShell 5.1 escapes every non-ASCII character as \uXXXX, so the
// stdout JSON is codepage-independent; OutputEncoding is still pinned to UTF-8 defensively.
//
// The one module the script needs is loaded by path, without PowerShell's own search for it: that search
// took 21 to 28 s on a native x64 host, each time (keiko-security, windows-powershell-program.ts).
export const WINDOWS_NATIVE_FILE_DIALOG_SCRIPT = `
${NO_POWERSHELL_MODULE_SEARCH}
${windowsModuleImport("Microsoft.PowerShell.Utility")}
$started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$rawStdin = [Console]::In.ReadToEnd()
$configJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($rawStdin.Trim()))
$config = $configJson | ConvertFrom-Json

$configured = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Add-Type -AssemblyName System.Windows.Forms
$loaded = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

Add-Type -ReferencedAssemblies 'System.dll', 'System.Windows.Forms.dll' -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace KeikoNativeFileDialog {
  internal static class NativeConstants {
    internal const uint FOS_PICKFOLDERS = 0x00000020;
    internal const uint FOS_FORCEFILESYSTEM = 0x00000040;
    internal const uint FOS_NOCHANGEDIR = 0x00000008;
    internal const uint SIGDN_FILESYSPATH = 0x80058000;
    internal const int ERROR_CANCELLED = unchecked((int)0x800704C7);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  // IFileDialog vtable order followed by the IFileOpenDialog extensions. Members that Keiko never
  // calls are declared (vtable slots must line up) but not used.
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName(out IntPtr pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(out IntPtr ppenum);
    void GetSelectedItems(out IntPtr ppsai);
  }

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class FileOpenDialogRcw { }

  // Sample only the enabled popup of our own invisible owner, independently of the modal message queue.
  // Never infer visibility from Show returning or from the owner itself.
  public sealed class DialogTiming : IDisposable {
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr owner, uint command);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    public static long ShowAt;
    public static long VisibleAt;

    private readonly object gate = new object();
    private readonly System.Threading.Timer timer;
    private readonly IntPtr owner;
    private bool closed;

    public static DialogTiming Observe(IntPtr owner) {
      return new DialogTiming(owner);
    }

    private DialogTiming(IntPtr owner) {
      this.owner = owner;
      timer = new System.Threading.Timer(Sample);
      ShowAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      timer.Change(16, System.Threading.Timeout.Infinite);
    }

    // A Forms timer depends on low-priority WM_TIMER dispatch. Explorer can already be
    // visible while its UI thread is busy. Read only window state from the worker.
    private void Sample(object state) {
      lock (gate) {
        if (closed || VisibleAt != 0) return;
        IntPtr popup = GetWindow(owner, 6); // GW_ENABLEDPOPUP
        if (popup != IntPtr.Zero && popup != owner && IsWindowVisible(popup)) {
          VisibleAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          return;
        }
        timer.Change(16, System.Threading.Timeout.Infinite);
      }
    }

    public void Dispose() {
      lock (gate) {
        closed = true;
        timer.Dispose();
      }
    }
  }

  public static class FolderPicker {
    public static string[] Show(string title, string defaultPath, IntPtr owner) {
      IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogRcw();
      dialog.SetOptions(
        NativeConstants.FOS_PICKFOLDERS |
        NativeConstants.FOS_FORCEFILESYSTEM |
        NativeConstants.FOS_NOCHANGEDIR);
      if (!string.IsNullOrEmpty(title)) {
        dialog.SetTitle(title);
      }
      if (!string.IsNullOrEmpty(defaultPath)) {
        try {
          Guid shellItemGuid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
          IShellItem folder;
          SHCreateItemFromParsingName(defaultPath, IntPtr.Zero, ref shellItemGuid, out folder);
          dialog.SetFolder(folder);
        } catch (Exception) {
          // Starting-location hint is best effort; an unresolvable hint must not break the dialog.
        }
      }
      // Owner the modal to the caller-supplied top-most window so it opens in the foreground,
      // in front of the browser, instead of behind it (issue #2151). IntPtr.Zero here would make
      // the dialog ownerless and, from this background helper process, land it behind the browser.
      int hr;
      using (DialogTiming.Observe(owner)) {
        hr = dialog.Show(owner);
      }
      if (hr == NativeConstants.ERROR_CANCELLED) {
        return null;
      }
      if (hr != 0) {
        Marshal.ThrowExceptionForHR(hr);
      }
      IShellItem item;
      dialog.GetResult(out item);
      IntPtr pathPtr;
      item.GetDisplayName(NativeConstants.SIGDN_FILESYSPATH, out pathPtr);
      try {
        return new string[] { Marshal.PtrToStringUni(pathPtr) };
      } finally {
        Marshal.FreeCoTaskMem(pathPtr);
      }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(
      [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
      IntPtr pbc,
      ref Guid riid,
      [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);
  }
}
'@
$compiled = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

function New-DialogOwner {
  # Invisible top-most owner form so the dialog opens in the foreground instead of behind the
  # browser window that triggered the request.
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.ShowInTaskbar = $false
  $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $owner.Opacity = 0
  $owner.Width = 1
  $owner.Height = 1
  $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
  return $owner
}

function Show-KeikoFileDialog {
  param($Config, [bool]$Multi)
  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Multiselect = $Multi
  $dialog.CheckFileExists = $true
  $dialog.CheckPathExists = $true
  $dialog.RestoreDirectory = $true
  $dialog.DereferenceLinks = $true
  if ($null -ne $Config.title -and [string]$Config.title -ne '') {
    $dialog.Title = [string]$Config.title
  }
  if ($null -ne $Config.defaultPath -and [string]$Config.defaultPath -ne '') {
    $dialog.InitialDirectory = [string]$Config.defaultPath
  }
  $filterParts = @()
  if ($null -ne $Config.filters) {
    foreach ($filter in @($Config.filters)) {
      $patterns = @(@($filter.extensions) | ForEach-Object { '*.' + $_ }) -join ';'
      $filterParts += ('{0} ({1})|{1}' -f [string]$filter.name, $patterns)
    }
  }
  $filterParts += 'All files (*.*)|*.*'
  $dialog.Filter = ($filterParts -join '|')
  $owner = New-DialogOwner
  try {
    $timer = [KeikoNativeFileDialog.DialogTiming]::Observe($owner.Handle)
    try {
      $result = $dialog.ShowDialog($owner)
    } finally {
      $timer.Dispose()
    }
  } finally {
    $owner.Dispose()
  }
  if ($result -ne [System.Windows.Forms.DialogResult]::OK) {
    return $null
  }
  return @($dialog.FileNames)
}

function Show-KeikoFolderDialog {
  param($Config)
  $title = ''
  if ($null -ne $Config.title) { $title = [string]$Config.title }
  $defaultPath = ''
  if ($null -ne $Config.defaultPath) { $defaultPath = [string]$Config.defaultPath }
  # Anchor the Common Item Dialog to the same invisible top-most owner the file dialog uses, so
  # the folder picker opens in the foreground instead of behind the browser that triggered it
  # (issue #2151). The owner form's window handle is created on first access and torn down with
  # the form once the pick settles.
  $owner = New-DialogOwner
  try {
    $paths = [KeikoNativeFileDialog.FolderPicker]::Show($title, $defaultPath, $owner.Handle)
  } finally {
    $owner.Dispose()
  }
  if ($null -eq $paths) {
    return $null
  }
  return @($paths)
}

$mode = [string]$config.mode
$paths = $null
if ($mode -eq 'open-directory') {
  $paths = Show-KeikoFolderDialog -Config $config
} elseif ($mode -eq 'open-files') {
  $paths = Show-KeikoFileDialog -Config $config -Multi $true
} elseif ($mode -eq 'open-file') {
  $paths = Show-KeikoFileDialog -Config $config -Multi $false
} else {
  # open-files-or-directories included: Windows has no single dialog for files and folders, and
  # the server never sends that mode here (its capability lists the separate dialogs instead).
  throw 'unsupported native dialog mode'
}

$timing = @($started, $configured, $loaded, $compiled, [KeikoNativeFileDialog.DialogTiming]::ShowAt, [KeikoNativeFileDialog.DialogTiming]::VisibleAt)
if ($null -eq $paths) {
  Write-Output (@{ timing = $timing; cancelled = $true; paths = @() } | ConvertTo-Json -Compress)
} else {
  Write-Output (@{ timing = $timing; cancelled = $false; paths = @($paths) } | ConvertTo-Json -Compress)
}
`;
