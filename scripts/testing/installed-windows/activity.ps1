# Project only operations for this attempt. Never print the source lines.
function Read-LaunchEvents([string]$Folder, [datetime]$Since, [string[]]$Operations) {
    foreach ($file in Get-ChildItem -LiteralPath $Folder -Filter 'activity-*.jsonl' -File) {
        foreach ($line in [IO.File]::ReadLines($file.FullName)) {
            if (-not $line) { continue }
            $entry = $line | ConvertFrom-Json -AsHashtable -DateKind String
            if (-not $entry['ts'] -or ([datetimeoffset]$entry.ts).UtcDateTime -lt $Since.ToUniversalTime()) {
                continue
            }
            if ($entry['op'] -in $Operations) { $entry }
        }
    }
}
