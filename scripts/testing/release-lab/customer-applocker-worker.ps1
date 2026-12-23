param([Parameter(Mandatory)][string]$LabRoot, [Parameter(Mandatory)][string]$Case)
$ErrorActionPreference = 'Stop'
$config = Get-Content (Join-Path $LabRoot 'config.json') -Raw | ConvertFrom-Json
$output = Join-Path $LabRoot 'results'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.User.Value -ne $config.UserSid -or $identity.Groups.Value -contains 'S-1-5-32-544') {
        throw 'Unexpected Windows account or administrator group membership'
    }
    if (![Environment]::UserInteractive -or $env:USERPROFILE -notlike "*\$($env:USERNAME)*") {
        throw 'The lab needs the desktop and the profile of a person'
    }
    # A login sets these. This process inherits none, and Git would look for the person's settings in
    # the Windows folder.
    $env:HOMEDRIVE = Split-Path $env:USERPROFILE -Qualifier
    $env:HOMEPATH = Split-Path $env:USERPROFILE -NoQualifier
    Remove-Item env:HOME -ErrorAction SilentlyContinue
    if ((Test-Path '\\.\pipe\docker_engine') -or (Get-Service docker -ErrorAction SilentlyContinue).Status -eq 'Running') {
        throw 'No case has a running container engine'
    }
    if ($Case -eq 'language') {
        # What a program gets that asks PowerShell for something while scripts are controlled. The
        # refused console calls prove that this machine would expose a product that relies on them.
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $ErrorActionPreference = 'Continue'
        $answers = [ordered]@{}
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            $answers.Mode = "$(& $powershell -NoProfile -NonInteractive -Command '$ExecutionContext.SessionState.LanguageMode')"
            if ($answers.Mode -eq 'ConstrainedLanguage') { break }
            Start-Sleep -Seconds 2
        }
        $answers.ConsoleWrite = "$(& $powershell -NoProfile -NonInteractive -Command '[Console]::Out.Write(''written'')' 2>$null)"
        $answers.ConsoleRead = "$('asked' | & $powershell -NoProfile -NonInteractive -Command '[Console]::In.ReadLine()' 2>$null)"
        $answers.InputObject = "$('asked' | & $powershell -NoProfile -NonInteractive -Command '$input' 2>$null)"
        # Only cmdlets and a permitted date type; no double quote, which 5.1 drops for a program.
        $query = 'Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { $_.CreationDate.ToFileTimeUtc() } | Measure-Object | ForEach-Object { $_.Count }'
        $answers.ProcessList = "$(& $powershell -NoProfile -NonInteractive -Command $query 2>$null)"
        $ErrorActionPreference = 'Stop'
        $answers | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'language.log')
        if ($answers.Mode -ne 'ConstrainedLanguage') { throw 'PowerShell is not in Constrained Language Mode' }
        if ($answers.ConsoleWrite -or $answers.ConsoleRead) { throw 'The console calls were not refused' }
        if ([int]"0$($answers.ProcessList)" -le 0) { throw 'A process list from cmdlets alone did not answer' }
    } elseif ($Case -eq 'facts') {
        # What Windows answers a program under the current rules. Decides no case.
        Set-Location -LiteralPath $config.Checkout
        $ErrorActionPreference = 'Continue'
        & $config.Node 'scripts/testing/release-lab/windows-host-facts.mjs' rules $config.Canary (Join-Path $output 'facts.log')
        $exit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($exit -ne 0) { throw 'The question to Windows broke' }
    } elseif ($Case -eq 'browser') {
        # Whether this machine opens a browser at all, asked without Keiko: once directly and once
        # as a program does that hands the address over with a small environment.
        $log = Join-Path $output 'browser.log'
        $class = 'Registry::HKEY_CLASSES_ROOT\http\shell\open\command'
        $choice = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice'
        "default command: $((Get-ItemProperty $class -ErrorAction SilentlyContinue).'(default)')" | Set-Content $log
        "chosen program: $((Get-ItemProperty $choice -ErrorAction SilentlyContinue).ProgId)" | Add-Content $log
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        foreach ($way in 'direct', 'small') {
            $address = "http://127.0.0.1:9/keiko-lab-$way"
            $start = New-Object System.Diagnostics.ProcessStartInfo
            $start.FileName = $powershell
            $start.Arguments = "-NoProfile -NonInteractive -Command Start-Process -FilePath '$address'"
            $start.UseShellExecute = $false
            $start.RedirectStandardError = $true
            if ($way -eq 'small') {
                $kept = 'PATH', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA'
                foreach ($name in @($start.EnvironmentVariables.Keys)) {
                    if ($name -notin $kept) { $start.EnvironmentVariables.Remove($name) }
                }
            }
            $child = [System.Diagnostics.Process]::Start($start)
            $errors = $child.StandardError.ReadToEnd()
            $child.WaitForExit()
            $found = ''
            for ($attempt = 0; $attempt -lt 30 -and !$found; $attempt++) {
                Start-Sleep -Seconds 1
                $found = (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$address*" -and $_.ProcessId -ne $child.Id } | ForEach-Object { $_.Name }) -join ' '
            }
            "$way exit $($child.ExitCode) reached '$found' $errors" | Add-Content $log
            # An open browser would take the next address without a process that shows it.
            Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 2
        }
    } elseif ($Case -eq 'allowed') {
        # Windows applies a new policy with a delay, so a refused start is asked again.
        $helper = Join-Path $LabRoot 'allowed-helper.exe'
        $answer = ''
        for ($attempt = 0; $attempt -lt 90; $attempt++) {
            try { $answer = "$(& $helper --probe-stdio-owner)" } catch { $answer = '' }
            if ($answer) { break }
            Start-Sleep -Seconds 2
        }
        if (!$answer) { throw 'AppLocker still refuses the program its policy allows' }
    } elseif ($Case -eq 'libraries') {
        # A library that Windows loads but Node.js cannot use answers otherwise than a refused one.
        $ask = 'try { process.dlopen({ exports: {} }, process.argv[1]) } catch (error) { console.log(error.message) }'
        $log = Join-Path $output 'libraries.log'
        $library = Join-Path $LabRoot 'canary.dll'
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            $answer = "$(& $config.Node -e $ask $library)"
            if ($answer -match 'group policy') { break }
            Start-Sleep -Seconds 2
        }
        "library: $($answer.Replace($library, 'canary.dll'))" | Set-Content -LiteralPath $log
        if ($answer -notmatch 'group policy') { throw 'AppLocker did not refuse the unsigned library' }
    } elseif ($Case -eq 'canary') {
        # The same system image runs in a policy-allowed location and is refused from the profile.
        & $config.Canary
        if ($LASTEXITCODE -ne 0) { throw 'The known allowed executable could not run' }
        $copy = Join-Path $env:USERPROFILE 'keiko-customer-lab-denial.exe'
        Copy-Item $config.Canary $copy -ErrorAction Stop
        try {
            # Windows applies a new policy with a delay, so an allowed start is asked again.
            for ($attempt = 0; $attempt -lt 90; $attempt++) {
                $allowed = $false
                try {
                    Start-Process -FilePath $copy -Wait -ErrorAction Stop
                    $allowed = $true
                } catch {
                    # The controlling job independently requires AppLocker event 8004 for this image.
                    Write-Output 'The user-writable executable was refused'
                }
                if (!$allowed) { break }
                Start-Sleep -Seconds 2
            }
            if ($allowed) { throw 'AppLocker did not refuse the user-writable executable' }
        } finally { Remove-Item $copy -Force }
    } else {
        $env:PATH = (Split-Path $config.Node) + ';' + $config.GitDirectory + ';' +
            (Join-Path $env:SystemRoot 'System32') + ';' + $env:SystemRoot
        if ($Case -like '*-container-stopped') { $env:PATH += ';' + $config.ContainerClient }
        if ($Case -like '*-programs-allowed' -or $config.CustomerProfile -eq 'windows-replaced-programs') { $env:PATH += ';' + $config.MavenBin }
        $client = Get-Command docker.exe -ErrorAction SilentlyContinue
        if ([bool]$client -ne ($Case -like '*-container-stopped')) {
            throw 'The Docker client does not match the case'
        }
        # Asked in this very case: a policy that is only configured proves nothing about the account.
        $powershell = if ($config.Shell) { $config.Shell } else { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
        $expected = if ($Case -like '*-script-rules' -or $config.ScriptRules) { 'ConstrainedLanguage' } else { 'FullLanguage' }
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            $mode = "$(& $powershell -NoProfile -NonInteractive -Command '$ExecutionContext.SessionState.LanguageMode')"
            if ($mode -eq $expected) { break }
            Start-Sleep -Seconds 2
        }
        Set-Content -LiteralPath (Join-Path $output "${Case}.log") -Value "Windows PowerShell $($PSVersionTable.PSVersion) answers in $mode" -Encoding utf8
        if ($mode -ne $expected) { throw "Expected PowerShell in $expected" }
        # The same rules decide which script files a check may start.
        $env:KEIKO_CUSTOMER_SCRIPT_RULES = if ($expected -eq 'ConstrainedLanguage') { 'true' } else { 'false' }
        if ($config.JavaHome) { $env:JAVA_HOME = $config.JavaHome }
        foreach ($name in 'JAVA_HOME', 'MAVEN_HOME', 'M2_HOME') {
            if ($config.WithoutToolHomes) { Remove-Item "env:$name" -ErrorAction SilentlyContinue }
            $folder = [Environment]::GetEnvironmentVariable($name)
            $place = if (!$folder) { 'not set' } elseif ($folder -like "$env:ProgramFiles\*") { 'below Program Files' } else { 'elsewhere' }
            Add-Content -LiteralPath (Join-Path $output "${Case}.log") -Value "$name $place" -Encoding utf8
        }
        $env:GITHUB_SHA = $config.Commit
        $env:GITHUB_RUN_ID = $config.RunId
        $env:GITHUB_RUN_ATTEMPT = $config.Attempt
        $env:KEIKO_CUSTOMER_CASE = $Case
        $env:KEIKO_CUSTOMER_BUILD_COMMIT = $config.BuildCommit
        $env:KEIKO_CUSTOMER_PLAIN_DRIVE = $config.PlainDrive
        $env:KEIKO_CUSTOMER_ATTEMPTS = Join-Path $output 'attempts.log'
        $env:KEIKO_CUSTOMER_PICTURES = Join-Path $output 'pictures'
        # Its two states run the same tasks, so each keeps its own pictures.
        if ($config.CustomerProfile -eq 'windows-ordinary-pc') { $env:KEIKO_CUSTOMER_PICTURES += "\$Case" }
        $env:KEIKO_CUSTOMER_SHELL = $config.Shell
        $env:KEIKO_CUSTOMER_ANSWER = $config.Answer
        $env:KEIKO_CUSTOMER_BREAKS = $config.Breaks
        if ($config.Repeats) { $env:KEIKO_CUSTOMER_REPEATS = $config.Repeats }
        if ($config.FolderPauseMs) { $env:KEIKO_CUSTOMER_FOLDER_PAUSE_MS = $config.FolderPauseMs }
        if ($env:KEIKO_CUSTOMER_SCRIPT_RULES -eq 'true') {
            # The rule this measurement is about: a launcher of the account's own must not start, while
            # the installed npm's launcher does. A refusal is written to the error output, which
            # Windows PowerShell would turn into a terminating error under 'Stop'.
            $launcher = Join-Path $env:TEMP 'keiko-customer-lab.cmd'
            Set-Content -LiteralPath $launcher -Value '@echo started' -Encoding ascii
            $ErrorActionPreference = 'Continue'
            for ($attempt = 0; $attempt -lt 60; $attempt++) {
                $started = "$(& cmd.exe /d /c $launcher 2>$null)" -match 'started'
                if (!$started) { break }
                Start-Sleep -Seconds 2
            }
            $words = "$(& cmd.exe /d /s /c "`"$launcher`"" 2>&1)"
            $code = $LASTEXITCODE
            $installed = "$(& cmd.exe /d /c npm.cmd --version 2>$null)"
            $ErrorActionPreference = 'Stop'
            Remove-Item $launcher -Force
            if ($started) { throw 'not measured: a launcher in the temporary folder could start' }
            if ($installed -notmatch '^\d+\.') { throw 'not measured: the installed npm launcher did not start' }
            Add-Content -LiteralPath (Join-Path $output "${Case}.log") -Value "a launcher in the temporary folder was refused with ${code}: $($words.Replace($launcher, 'the launcher'))" -Encoding utf8
        }
        if ($config.Answer -eq 'shell-refused') {
            $installed = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            for ($attempt = 0; $attempt -lt 60; $attempt++) {
                $started = $false
                try { & $installed -NoProfile -NonInteractive -Command 'exit 0' | Out-Null; $started = $true } catch { $words = $_.Exception.Message }
                if (!$started) { break }
                Start-Sleep -Seconds 2
            }
            if ($started) { throw 'not measured: Windows PowerShell could start' }
            Add-Content -LiteralPath (Join-Path $output "${Case}.log") -Value "Windows PowerShell was refused: $words" -Encoding utf8
        }
        if ($config.Answer -eq 'temp-denied') {
            # Programs in the temporary folder may be written and read, but not started. Keiko's supervisor is
            # copied elsewhere; its Node.js for project checks is copied there.
            & icacls.exe $env:TEMP /deny "*$($config.UserSid):(OI)(IO)(X)" | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Could not deny programs in the temporary folder' }
            $copy = Join-Path $env:TEMP 'keiko-customer-lab-denial.exe'
            Copy-Item -LiteralPath $config.Canary -Destination $copy
            $started = $false
            try { & $copy | Out-Null; $started = $true } catch { Write-Output 'A program in the temporary folder was refused' }
            Remove-Item $copy -Force
            if ($started) { throw 'A program in the temporary folder could start' }
        }
        $env:CI = 'true'
        # Trust the administrator-provisioned fixture checkout for this child only.
        $env:GIT_CONFIG_COUNT = '1'
        $env:GIT_CONFIG_KEY_0 = 'safe.directory'
        $env:GIT_CONFIG_VALUE_0 = $config.Checkout.Replace('\', '/')

        Set-Location -LiteralPath $config.Checkout
        $arguments = @('scripts/testing/release-lab/customer-environment.mjs',
            $config.CustomerProfile, (Join-Path $output 'receipts'))
        if ($config.Archive) { $arguments += @($config.Archive, $config.Sha256) }
        if ($Case -eq 'cleanup') {
            $arguments = @('scripts/testing/release-lab/customer-cleanup.mjs', $config.Cleanup,
                $config.Repetitions, (Join-Path $output 'cleanup.json'))
            $arguments += if ($config.Archive) {
                @('tarball', $config.Archive, $config.Sha256)
            } else { @('npm', $config.Version) }
        }
        if ($Case -eq 'large-project') {
            $arguments = @('scripts/testing/release-lab/customer-large-project.mjs', $config.LargeProject)
            $arguments += if ($config.Archive) {
                @('tarball', $config.Archive, $config.Sha256)
            } else { @('npm', $config.Version) }
        }
        if ($Case -eq 'workbench-day') {
            $arguments = @('scripts/testing/release-lab/customer-workbench-day.mjs')
            $arguments += if ($config.Archive) {
                @('tarball', $config.Archive, $config.Sha256)
            } else { @('npm', $config.Version) }
        }
        if ($Case -eq 'cold-start') {
            $arguments = @('scripts/testing/release-lab/windows-cold-start.mjs', $config.ColdStart)
            $arguments += if ($config.Archive) {
                @('tarball', $config.Archive, $config.Sha256)
            } else { @('npm', $config.Version) }
        }
        # Windows PowerShell turns a native program's first stderr line into a terminating error
        # under 'Stop'. The exit code alone decides the case.
        $ErrorActionPreference = 'Continue'
        if ($config.CustomerProfile -eq 'windows-ordinary-pc') {
            # Facts for the reader, with script rules and without; they decide nothing.
            & $config.Node 'scripts/testing/release-lab/script-rule-facts.mjs' 2>&1 | ForEach-Object { "$_" } |
                Out-File -LiteralPath (Join-Path $output "${Case}.log") -Encoding utf8 -Append
        }
        & $config.Node @arguments 2>&1 | ForEach-Object { "$_" } |
            Out-File -LiteralPath (Join-Path $output "${Case}.log") -Encoding utf8 -Append
        $exit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($exit -ne 0) { throw 'The selected customer case failed' }
    }
    Set-Content -LiteralPath (Join-Path $output "${Case}.ok") -Value 'passed'
    exit 0
} catch {
    Set-Content -LiteralPath (Join-Path $output "${Case}.error") -Value "worker-failed: $($_.Exception.Message)"
    exit 1
}
