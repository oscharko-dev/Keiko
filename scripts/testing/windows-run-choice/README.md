# Windows 11 Workbench qualification

Run from the root of the signed Git checkout in an ordinary x64 desktop session. The kit archives HEAD, builds it, packs it and installs that one candidate with npm in disposable directories. Receipts record HEAD, its tree, the packed product and server digests, the reviewed Windows runtime 1.1.12 with OpenCode 2.6.7, the selected shell, policy scopes, account type and elevation. The kit makes local synthetic projects and uses a loopback model twin. It needs no model account or API key. It uses no project setting or product switch.

## Desktop run

Use an English Windows 11 x64 VM with Git for Windows, tar.exe, Edge, Node and npm as pinned in package.json, a working build toolchain and access to the project’s npm dependencies. Node and npm should come from the same directory. Check with `node --version` and `npm.cmd --version`. Run each command from the checkout root in a normal Command Prompt. Use a new result path each time.

A standard account runs without a flag. For the owner's desktop login, whose Administrators membership has a filtered token, append `--allow-unelevated-admin` exactly as below. The kit checks membership, integrity and the effective token both before and after the cases. A high token fails even with that option. Receipts record the opt-in and account class without the account name or SID.

Use separate VM snapshots prepared by the lab. Keep the desktop session open. The kit observes Group Policy and AppLocker, never writes their settings, and never requires a PowerShell script to start the desktop entry. Let the kit build and install under the account being tested. Build and packaging use the command-file starters and Node outside the Workbench. Workbench commands come through the installed model tool interface.

### Clean Windows with Windows PowerShell 5.1

All five execution-policy scopes must read Undefined. An empty AppLocker policy is required for plain and upgrade.

```bat
scripts\testing\windows-run-choice\run.cmd Undefined plain "%TEMP%\cw38-plain.json" --allow-unelevated-admin
scripts\testing\windows-run-choice\run.cmd Undefined upgrade "%TEMP%\cw38-upgrade.json" --allow-unelevated-admin
```

The upgrade case installs the published 1.13.0 package, writes a chat using the paired old product, shuts it down, verifies schema 116 and seeds each of the two historical project answers in separate lab databases. It starts the candidate on the old state and reads that message through the API after another restart. It needs access to the 1.13.0 package in the configured registry. A missing baseline leaves this proof open.

### Company policy

Use a snapshot in which MachinePolicy is AllSigned and the PowerShell launcher for npm is unsigned. Keep the scope as the organization configured it.

```bat
scripts\testing\windows-run-choice\run.cmd AllSigned plain "%TEMP%\cw38-company.json" --allow-unelevated-admin
```

The twin first requests plain npm test. It checks the provider response for the unsigned npm.ps1 refusal and the Windows instructions for npm.cmd and npx.cmd. It then asks for the equivalent command file. The failing and passing project tests must run. The instruction check is against the actual system messages. The twin is a repeatable script, so this measures the delivery of the instruction and the result of the fallback, not an arbitrary model's reliability.

The terminal reports the shell major version, MachinePolicy, the Process scope and the effective policy. The default case requires RemoteSigned in the child. In the company case the Process preference is still RemoteSigned while the effective policy stays AllSigned. Both cases reread the host after shutdown. The kit changes no policy on the host.

### AppLocker

Use separate enforced executable-rule snapshots, one that blocks the runtime helper and one that blocks rg.exe. The rule has to cover the file the candidate installs, wherever the kit extracts it, so a publisher or hash rule serves. The kit installs the candidate, checks that the installed helper is unchanged since the verified install and that the installed rg.exe is the reviewed one, requires an effective deny for the account, starts the blocked installed file once and then requires AppLocker event 8004 for exactly that path. It records the program and both SHA-256 values. A missing event, or a log the account cannot read, leaves the case failed. Other tools and the product must still be usable. The test does not write any rules.

```bat
scripts\testing\windows-run-choice\run.cmd Undefined helper "%TEMP%\cw38-helper.json" --allow-unelevated-admin
scripts\testing\windows-run-choice\run.cmd Undefined ripgrep "%TEMP%\cw38-rg.json" --allow-unelevated-admin
```

Use the corresponding line on each VM. An unavailable or unreadable rule set, an executable that starts, or a missing block event cannot prove a blocked case. The denied launch here is an independent lab control. A Workbench run must use the direct launch and Keiko’s own text search even when the program is unavailable.

### PowerShell 7

On a snapshot with pwsh.exe on PATH, add `--pwsh7` to each command. A mismatch between the measured shell and the requested version fails. Keep receipts separate from the 5.1 snapshots. PowerShell 7 checks its own policy configuration. A Windows PowerShell setting alone need not apply to pwsh. Provision MachinePolicy for the shell under test through the VM owner's normal administration. PowerShell source reviewed, Windows measurement still open.

### Disposable hosted runner

The separate fresh-account adapter needs an interactive disposable runner where its scripts are permitted. Use the existing Windows disposable runner contract. It requires the standard account receipt. The consent flag never goes to this worker. Add `-Pwsh7` when pwsh.exe is installed. Preserve any incomplete receipt if the runner reaches its 15-minute limit.

```powershell
.\scripts\testing\windows-run-choice\run.ps1 -Receipt "$env:RUNNER_TEMP\cw38-standard.json"
```

## Reading a receipt

Each invocation starts with Ask for approval, then Supervised workspace, then Full access. In every mode a new repository starts with no repository instructions. Native tools read, find text, create a file, run a deliberately failing test, edit, verify green, undo and restore both files byte for byte. A long command has a parent and a child. Both must be live before Stop. Neither may survive. The next task runs in that project, followed by a restart with fresh browser storage. The Windows notice must be offered exactly once. The existing browser pairing refusal must hold during a live run. The project script trust decision is counted separately from tool approvals. Effective mode, offered tools, approvals and trust evidence are captured per case.

The paired macOS reference measured 4, 1, 1 decisions for the first task, interruption and second task in Ask for approval and 0, 0, 0 in each of the other modes. In the AllSigned lane one additional script launch is refused before npm.cmd executes. The default mode must approve that additional request. The script-trust gate is separate. Only Supervised workspace asks once when a trust grant can allow a project check. Ask for approval asks for each command. Full access already permits the check. The macOS reference approves npm run hold in Supervised workspace. Windows asks for that unclassified script, and also asks for explicit npm.cmd starters under AllSigned. The observations and the expected deltas are both in the receipt. The model's tool list identifies missing terminals. On Windows Keiko supplies repository search and file discovery in place of native grep and glob. No terminal, an unexpected mode, different approval counts or missing search results prevent a passing receipt.

Each observation is checked against its expected value and a deliberately wrong control. A closed result needs both. Cases start as `not run`. A launch or policy failure leaves later checks open. Preserve receipts with `complete: false`. Use a new path for the next run. Read the host, stage and failed row before checking the per-case evidence. Receipts contain tool names, counts, policy classes, binary identities and statuses only. In the desktop kit, successful runs remove the temporary folders. On failure, the console identifies the private build and case folders retained on that machine. Keep the Activity Log and CLI files there for local diagnosis. Share only the receipt and a validated support projection. The last snapshot records the state, completed tool count, whether the model finished and approval count. Remove both folders after diagnosis.
