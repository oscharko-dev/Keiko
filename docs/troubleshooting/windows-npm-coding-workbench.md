# Windows npm Coding Workbench availability

Tracks [#3665](https://github.com/oscharko-dev/Keiko/issues/3665) and the earlier report
[#3658](https://github.com/oscharko-dev/Keiko/issues/3658).

## Symptom

A Windows checkout cannot be selected, Start is unavailable, or the Workbench reports
that commands run without a sandbox.

## Root cause

A checkout and its installed runtime are checked separately. Local selection compares the
canonical Git checkout root using Windows path spelling. A selected folder inside Keiko's
own state, including a project's `.keiko`, remains outside the workspace.

A native Windows Workbench task starts OpenCode directly under the signed-in account, without the
Windows sandbox (ADR-0043 D21, amendment 1.28). The model's commands have that user's Windows
rights, and the host's network and application control policy applies. Modes, tools, approvals,
Undo and the audit trail are the same as on macOS. One notice per installation explains this, and
the run details keep it. Starting a task asks no question about protection and offers no choice.

A project check inside a task can still ask. Without a container runtime and without a usable
process supervisor, the check asks **Run without sandbox** or **Don’t run**. A check outside a
Workbench task never asks; it is refused instead.

## Diagnostic steps

1. Inspect the local Activity Log for the selection request's correlation ID.
   `task-workspace.lifecycle` records activation and a closed failure reason.
2. Check runtime availability in the Workbench. A failed sidecar or native image verification
   blocks startup. A missing runtime and an optional helper that could not start have different
   remedies.
3. If a project check inside a task waits for an answer, `runtime.process-guard.choice-asked` names
   the reason (`blocked` or `unanswered`) and `runtime.process-guard.choice-answered` the decision,
   `withdrawn` when Windows started the supervisor before anyone answered, or `superseded` when more
   than 32 starts waited and this was the oldest.
4. Look for `runtime.process-guard.unavailable` and the run ID. Every new native Windows Workbench
   run records it with the reason `chosen-standalone`; that is expected and not a fault. `missing`,
   `policy-refused` and `spawn-refused` identify the point at which the supervisor became
   unavailable. A failed preparation can mean that Windows PowerShell never reached the private copy
   check. Check the volume and owner inspection events for the same run. A missing process ID tells
   Keiko that the program did not start. Only the system's event logs can confirm an application
   control decision. The secure text reader is a separate component. Its contained descriptor reads
   record `coding-runtime.workspace-read` without any file name or content.

5. If Start still fails, check `runtime.confinement.failed` for the same run ID.
   A `windowsRuntimeSpawn` value means Windows could not start OpenCode itself.
   `unknown` alone does not identify a policy decision. Ask the team that manages the
   machine to check application control events for the installed runtime at that time.

6. After an interruption, look up `coding-runtime.run.recovery-pending` for the run.
   The first entry identifies the interrupted run. The result entry names `windowsCleanupReason`.
   A `coding-runtime.lifecycle` diagnostic with `reconcile-failed` can mean Keiko could not
   save the result. Refresh the run to retry the write.

## Reading the Windows support inventory

The following three identifiers help locate the code that handled a launch. They do
not appear as error messages in the Workbench.

- `keiko-security/windows-process-creation` is a module. It distinguishes a program
  that never started from a failure after launch. Check the launch phase before
  interpreting a refusal.
- `WindowsProgramNotRunError` and `WindowsProgramHostStartError` are internal error
  classes. Windows PowerShell was refused, ended or stayed silent before a check ran.
  Look for `security.windows-program.run`, whose `failureKind` names the reason, and the
  related supervisor availability event. `refused-earlier` means that Keiko started
  nothing because an earlier PowerShell had ended without answering; after the machine's rules have
  changed, close the Workbench and open it again. `not-answered-yet` means that an earlier one is still
  running and has said nothing; `answered-late` follows when it does. Neither establishes a policy refusal.
- `WindowsStepToolchainError` is an internal signal for a refused folder grant before
  a project command started. Look for `editor.verification.windows-step-refused`
  with code 8 and `editor.verification.windows-step-toolchain-roots` on the same
  correlation. The count tells how many optional folders Keiko omitted. The step
  names the affected variables (`JAVA_HOME`, `MAVEN_HOME` or `M2_HOME`) without
  identifying a refused path. If the check needs those tools, ask the team that
  manages the machine to make the installation available to the signed-in user.
  A second refusal ends the step in the sandbox. The helper does not identify
  which folder it refused.
- `WindowsStepNpmGrantError` is an internal signal for the same refusal of an npm step.
  Keiko then runs the step in the same sandbox from its own copy of the installed npm.
  `editor.verification.windows-step-npm` with `confirmed` means the check ran that way and
  needs no action. `unavailable` names why no copy could be made. The check then reports
  that Windows could not grant the required folder access and names the next step: run the check again, then use a tool
  installed for the signed-in user, or ask the administrator to let application packages read
  its folder. Repair the Node.js installation when the reason is `missing`.
- `editor.verification.windows-script-probe` appears after an npm step that ended with exit code 1
  and said nothing. `refused` means that Windows did not run a script file (`.cmd`) which the
  check starts, such as a second npm or a tool of the project. The check shows "Cannot run here".
  A rule of the organization is the usual cause; Keiko respects it. Run the check where script
  files are allowed, for example in the build pipeline. `ran` and `inconclusive` leave the check
  as an ordinary failure. A script that prints something itself before the refused file is not
  recognized and also stays an ordinary failure.

## Resolution

Choose a regular project checkout. If the Workbench reports a missing or damaged runtime,
restore the approved package using the installation method for that machine. In a managed
installation, contact the team that supplies the package. Keep application control enabled.
The notice that commands run without a sandbox needs no action. A project check that asks first
needs an answer: **Run without sandbox**, or **Don’t run** until the IT team allows the supervisor.

An interrupted run blocks nothing. Open its task in Coding History and check the saved work.

- "The run was interrupted" names the last action when it was still open. Check its result first.
- "A program of this run may still be running" means that files in the folder may still change.
  Choose **New worktree** for the next task, or look for the program in Task Manager. Keiko checks
  again by itself and removes the note once the end is proven.

## Release impact

Windows npm installations can start verified Workbench runs without an executable supervisor.
A missing or policy-refused secure reader permits bounded text reads and snapshots within
the current workspace. It supplies no directory listing, binary read or native stat capability.
