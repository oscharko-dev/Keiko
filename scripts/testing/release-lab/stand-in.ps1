# Another program in the place of one of Keiko's, as a protection program does it (#4931): the start
# succeeds, a program with nothing to say runs for a while and ends. Windows starts it by its file name.
$standInOptions = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options'

function New-StandIn([string]$Program) {
    # It is started under its own name, with the refused command line behind these arguments.
    Add-Type -OutputAssembly $Program -OutputType ConsoleApplication -Language CSharp -TypeDefinition @'
using System; using System.IO; using System.Threading;
public static class MessageProgram {
    // Keiko's own copy for project checks has the file name of every Node.js, but a folder of its own.
    static string Name(string image) {
        string folder = Path.GetFileName(Path.GetDirectoryName(image) ?? "") ?? "";
        return (folder.StartsWith("keiko-step-node-") ? "step-" : "") + Path.GetFileName(image);
    }
    static void Note(string file, string what, string image) {
        for (int i = 0; i < 50; i++) {
            try { File.AppendAllText(file, DateTime.UtcNow.ToString("o") + " " + what + " " + Name(image) + "\r\n"); return; }
            catch (Exception) { Thread.Sleep(20); }
        }
    }
    public static int Main(string[] a) {
        int seconds = int.Parse(a[0]);
        Note(a[1], "started", a[4]);
        if (a[3] == "tells") Console.Error.WriteLine("This program was blocked by your administrator.");
        Thread.Sleep(seconds < 0 ? Timeout.Infinite : seconds * 1000);
        Note(a[1], "ended", a[4]);
        return int.Parse(a[2]);
    }
}
'@
}

function Set-StandIn([string[]]$Images, [string]$Program, [int]$Seconds, [string]$Attempts, [int]$Code, [string]$Says) {
    foreach ($image in $Images) {
        # Without -Force, because that would also remove the exempted path below an existing key.
        if (!(Test-Path -LiteralPath "$standInOptions\$image")) { New-Item -Path "$standInOptions\$image" | Out-Null }
        Set-ItemProperty -LiteralPath "$standInOptions\$image" -Name Debugger -Value ('"{0}" {1} "{2}" {3} {4}' -f $Program, $Seconds, $Attempts, $Code, $Says)
    }
}

function Remove-StandIn([string]$Image) {
    Remove-ItemProperty -LiteralPath "$standInOptions\$Image" -Name Debugger -ErrorAction SilentlyContinue
}
