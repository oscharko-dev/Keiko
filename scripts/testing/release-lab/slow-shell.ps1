# Lets Windows PowerShell answer as always, only later, as a busy scanner does (#4931). Windows starts
# a small program in its place, which waits and then starts a copy of the real one.
function Install-SlowShell([string]$Program, [string]$Shell, [int]$DelayMs, [string]$Only = '*') {
    # `Only` names the one account that has to wait; the others get their answer at once.
    # A program that is there may run at this moment, also as the parent of the script that asks.
    if (!(Test-Path -LiteralPath $Program)) { New-SlowShell $Program }
    $image = Get-SlowShellImage
    if (!(Test-Path -LiteralPath $image)) { New-Item -Path $image | Out-Null }
    Set-ItemProperty -LiteralPath $image -Name Debugger -Value ('"{0}" {1} "{2}" "{3}" --asked' -f $Program, $DelayMs, $Shell, $Only)
}

function New-SlowShell([string]$Program) {
    Add-Type -OutputAssembly $Program -OutputType ConsoleApplication -Language CSharp -TypeDefinition @'
using System; using System.Diagnostics; using System.Threading;
public static class SlowShell {
    public static int Main(string[] a) {
        string line = Environment.CommandLine;
        // Behind the marker stand the image that was asked for and its arguments, exactly as written.
        string rest = line.Substring(line.IndexOf(" --asked ", StringComparison.Ordinal) + 9).TrimStart();
        int end = rest[0] == '"' ? rest.IndexOf('"', 1) + 1 : rest.IndexOf(' ');
        if (a[2] == "*" || string.Equals(a[2], Environment.UserName, StringComparison.OrdinalIgnoreCase)) Thread.Sleep(int.Parse(a[0]));
        var start = new ProcessStartInfo(a[1], end <= 0 ? "" : rest.Substring(end)) { UseShellExecute = false };
        using (var shell = Process.Start(start)) { shell.WaitForExit(); return shell.ExitCode; }
    }
}
'@
}

function Get-SlowShellImage {
    return 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\powershell.exe'
}

function Uninstall-SlowShell {
    Remove-ItemProperty -LiteralPath (Get-SlowShellImage) -Name Debugger -ErrorAction SilentlyContinue
}
