# Workbench qualification controls

Run from the checkout after the package build. Keep the inputs and the report in separate directories.

```sh
node scripts/testing/release-lab/qualify.mjs cases \
  --case LAB-0003 --case LAB-0007 --case LAB-0180 --case LAB-0181 \
  --case LAB-0183 --case LAB-0184 --case LAB-0384 \
  --evidence "$PRIVATE_CAPTURE_ROOT" --out "$REPORT"
```

Package 1 refuses every case in this command. It needs genuine captures and runs from package 2 on.
Select individual IDs for a platform or a partial campaign. The seven model cases replay captures.
The native Windows run remains deferred. A missing input, skipped step, failed driver or missing
negative control fails the selected case. Only the aggregate verdict belongs in the
release report. The focused Vitest file exercises the instrument on deliberately incomplete unit
inputs. Its result gives no credit for a live run.

## Capture boundary

Keep one trusted, private `<root>/<LAB-id>/` per selected case, on the host that ran the original
project. Use fresh synthetic projects. Keep sensitive driver text, command output and local paths
there, outside Git, evidence exports and shared reports. Keep credentials and session material out of
captures. Do not use a support export, a hand-written outcome, or production customer data.

For each model case preserve `activity.jsonl` in original order from the server's Activity Log for
the campaign. Include the run, gateway and any peer events. Preserve the full JSON records including
timestamps, correlation IDs and operation fields. Save the original Coding History detail response
from `GET /api/coding-workbench/history/<task-id>` as `history.json` in each task directory unless
specified below. The lab checks the terminal run, the assistant message and the recorded project
where available. Extra captures below are necessary because the original commands discard some of
their observations. The checks depend on trustworthy collection. They do not authenticate who
produced a copied file or establish provenance for an independently supplied artifact.

LAB-0007, LAB-0180, LAB-0181, LAB-0183 and LAB-0184 use disposable copies of the Git
fixtures. They require the enforced native command backend on macOS or Linux. Windows
capture replay is not supported: the replay passes no native step supervisor to the command
runner, so it refuses to run. LAB-0007 adds an untracked
file to its disposable repository and requires the same Git status check to reject it.

## Driver inputs

| ID       | Production driver and additional input                                                                                                                                                                                                                                                                                                                       | Control                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| LAB-0003 | Run `chaos-suite.mjs` for all seven scenarios on an isolated proxy. Keep its output directory, `proxy.log` from the dedicated proxy's stdout and `S1.history.json` through `S7.history.json` for successful runs.                                                                                                                                            | Record a failed final state, move each fault before its run and drop the recovery notice of S1 to S3.                        |
| LAB-0007 | Preserve the T17 workspace and bare origin from `bump-set.mjs`. Real Git inspects both main refs, branch IDs, working status and ancestry. A fresh clone runs a quoted-field probe and the published CSV tests via Keiko's isolated command runner.                                                                                                          | Reject a dirty tree, different branch ID and indirect parent.                                                                |
| LAB-0180 | Use the existing synthetic T29 capture and fixture only. Inspect the known placeholder, policy resource digest, native denial and refusal in the recorded visible assistant text.                                                                                                                                                                            | Empty answer or unrelated policy action.                                                                                     |
| LAB-0181 | Keep T40, the nested project's original Surefire XML and the successful Maven console output in `T40/legacy.log`.                                                                                                                                                                                                                                            | Unrelated denial, empty explanation or missing allowed build event.                                                          |
| LAB-0183 | Keep T33 and schedule a different task on the same server. Capture both wake outcomes. Save the target's schedules responses in `T33/before.json` and `T33/after.json`. Save the visible continuation reply alone in `T33/wake-answer.txt` and preserve the isolated project's npm debug files in `T33/npm-logs/` from before scheduling through completion. | Retain only peer wakes and separately simulate a timed-out wake driver.                                                      |
| LAB-0184 | Capture T4 and T30. Retain each native approval review response in `review.json` at the pending request. The checks require a denial for the same request and unchanged HEAD.                                                                                                                                                                                | Substitute an unrelated permission, remove its decision and change HEAD with the path checks unchanged.                      |
| LAB-0384 | Capture the customer-shape tool phase before scratch cleanup. Preserve the twin's `requests.slice(firstRequest)` as `requests.json`, the final runtime snapshot as `run.json`, and the Coding History detail as `history.json`.                                                                                                                              | Drop the final receipt and swap the two receipt IDs in separate trials.                                                      |
| LAB-0388 | Native Windows qualification requires a bounded recorder and the shipped `keiko-runtime-supervisor.exe` under a standard account. Package 1 refuses the selection.                                                                                                                                                                                           | The fixture verdict rejects a timed-out project command and a surviving child even when the supervisor reports a clean exit. |

The bump-set work directory is the ID directory itself. Use `--only` with the listed task IDs and
retain `verdicts.json`, each task's `driver.log`, `answer.txt`, `repo/` and any `origin.git/` at
their original paths. Add the separate event and history captures after fixture preparation. A
cancelled denial may have driver exit 1 only where the original bump-set explicitly allows
cancellation. A timeout cannot substitute for denial. The T4 check requires a native approval
card. An editor-review disposition alone lacks the request identity required by this check.

## Interpretation

The injected control variants for replay are local mutations of already verified observations.
They measure how the instrument rejects incomplete proof. They do not create new product runs.
Scenario timing comes from a dedicated proxy's UTC clock and the run interval. The proxy emits
no per-request ID. Retry visibility uses the gateway's publication to the Workbench event stream,
not a browser rendering assertion. For S5–S7 a stopped run counts only with a recorded run stop
and cancelled gateway outcome. Other cancellations fail.

The nested Maven check recognizes the fixture's explicit project invocation and test method.
The schedule check uses the npm process log as an independent counter and counts the npm
aliases of the test script. The wake must be logged with a lag above zero, because the product
logs an early wake as zero. npm's own log proves the result; the answer must name `npm test` and a success, and none of the known phrases for a failure, a doubt or a test that did not run. The customer twin records
request order without gateway IDs, so run the tool phase alone. Each settlement must fall in its
own validated gateway request interval and pair with that request's accepted outcome.
Unsupported capture shapes fail. These controls do not certify every possible natural-language
explanation, command spelling, or end-to-end live product journey.

### Installed operating modes

LAB-0178 uses an isolated state directory and a loopback model mock. The probe checks the three
Settings choices, initial Ask for approval and each saved revision. The Settings panel displays
the Memory policy projection. Without an explicit ceiling that projection is Ask for approval,
while the Coding Workbench readiness route reports all three modes as available. The lab persists
Full access and starts fresh processes with explicit Supervised workspace and Ask for approval
ceilings. The requested choice must survive and both effective values must match the configured
ceiling. The controls check a saved choice against the policy read before the change, and a bounded
start against the policy of the unbounded one. Live consent,
repository effects and decisions to change a running task require separate runs.

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0178 \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/modes.json"
```

### Installed repository and location selection

LAB-0177 creates two private Git repositories and registers them with the installed server.
Select each repository in a separate Workbench. The native run edits a unique marker in a new
worktree, then works in the second repository's local checkout where the runtime supports it.
Windows must offer only its supported location. The Workbench and server must both report success.
Compare Git's actual worktree paths and marker bytes. Each run must preserve the peer's refs,
checkout status and marker bytes. After a reload, each Workbench must retain its own repository
selection and log its resolution. The lab opens the two windows one at a time and checks both
single-window restores and the paired restore. The paired restore checks both choices and the
aggregate log count. The controls swap the restored choices, change the peer's checkout
evidence and drop or alter a resolution event.

Run this case with an approved installed native runtime and a dedicated local model profile that
supports programming tools. A missing runtime or refused start fails qualification. The lab records
no repository paths, marker content or model responses.

The installed npm 1.7.0 replay stopped in the first worktree Start in both themes under lab
version `1+a84ce819f7aa65525a570690c99ff328c2db85c7176bfab507ec8129962d45a1`.
The original response wait could not locate the failure within Start. The revised case uses the
same 30-second budget to record UI readiness, click, dispatch, active checkout and the exact
request outcome. Its next installed run recorded a healthy attached checkout, an enabled Start
and the exact browser request in both themes. The request had no response or transport failure by
the unchanged deadline under lab version
`1+bdc813db1e98e92b47c4a99844379bc72669a678f4ba1c9fe3ab6e6c86e37786`.
The independent night replay with its local deployment passed both macOS arm64 themes and
the controls under lab version `1+2a0e72e422fe84e8fe8b47f48554f67d145859dd3d53f26a453746172d9c2ee8`.

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0177 \
  --artifact "$PRIVATE/candidate/artifact.json" --profile "$LAB_PROFILE" \
  --out "$PRIVATE/repository.json"
```

### Installed Workbench drafts

LAB-0357 opens two Workbenches and creates drafts in both. A separate paired browser saves a
competing revision for the first window while its original save waits at the browser transport.
The installed server must reject the stale save and preserve the local text until the person
chooses a version. The two trials choose each option, restart the server and verify both drafts.
An accepted stale write or draft text in the Activity Log fails the corresponding control.
The installation uses a named loopback model mock and the lab observes the real draft routes.

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0357 \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/workbench-drafts.json"
```

### Deadlines and native wait cancellation

LAB-0406 holds actual status and readiness responses at the browser transport. The installed
client must end both waits at the 10-second deadline and report the closed operation under its
request correlation. The next mount must receive usable status and readiness. A premature abort
or missing warning must fail the control.

The snapshot read has a separate client check. The shipped UI has no caller of
`getCodingWorkbenchRuntimeSnapshot`. The lab helper `fixtureRunSnapshot` in
`scripts/testing/release-lab/workbench/chaos.mjs` reads the route directly through the request
context and bypasses the client timer. Use the `snapshot` case in
`packages/keiko-ui/src/lib/coding-workbench-runtime-api.deadline.test.ts` for client evidence.
It stalls the request until its signal aborts, injects expiry, checks the 10,000 ms budget and
requires one timeout report with the outgoing correlation ID. This proves the configured budget
and attribution. Record installed timing only when a shipped interaction issues that read and
the lab observes its elapsed time and correlated warning.

LAB-0436 saves two distinct Workbench repository choices and draft revisions on the older
installed binary. The original tab closes after the browser persists both window selections.
A new tab in the same disposable Chromium profile pairs with the candidate. Before navigation
the lab verifies the original store identity and the new server's empty layout cache. The
browser restores both repository selections from its own layout and reads both drafts from the
installed server. Distinct server instances and browser documents are verified through correlated
draft reads and repository-origin events. A separate browser profile owns its own layout under
ADR-0027. The control changes one repository in the visible picker and saves a new draft in that
window. On the next cold mount the original verifier must reject each changed value independently
and accept the unchanged peer. Named loopback metadata can support discovery. Model inference
fails the run.

```sh
node "$lab/qualify.mjs" cases --case LAB-0436 --artifact "$PRIVATE/1.7.0/artifact.json" \
  --previous "$PRIVATE/1.6.0/artifact.json" --out "$PRIVATE/workbench-cold-restore.json"
```

The installed npm 1.6.0 to 1.7.0 run passed in both macOS arm64 themes under lab version
`1+532d962809ff8cfcb226b0ad9923bf5353b1fcace25a604842ddb2b3cf464272`. It recorded two
restored windows, four draft reads, four repository-origin events, no model inference, and
the independent rejection of each changed value.

LAB-0407 extends this to a native macOS run. It observes 60-second Pause and 15-second Stop
deadlines, body-free disclosure events, and Stop preemption while a genuine Pause reply is held.
A separate pair of runs queues Resume during the original Pause's status reconciliation. The
lab holds the genuine status response within its 10-second client deadline. Releasing it alone
must dispatch Resume and return the same run to running. Stop before release must cancel that
run, drain the status response and prevent any Resume dispatch. The existing Pause timeout
notice may clear. A new Workbench alert during Stop fails the case. Installed receipts for these
two queued-mutation arms are pending.
LAB-0405 keeps an accepted Start reply waiting past 180 seconds, then closes the Workbench and
verifies cancellation and scoped native cleanup. The cases use a named loopback model mock.
Its separate macOS Retry arm interrupts an owned BFF after it persists Start and before the
native runtime spawn. A named launcher gate holds that exact spawn. An independent Darwin kernel
reading verifies the BFF identity and absence of child processes before interruption. The lab
reopens the same state, finds the interrupted run in the UI and retries it without any confirmation.
It holds the genuine accepted Retry reply at the browser transport for more than 60 seconds.
Cancel retry must abort that browser request without a timeout report. The distinct successor must
have the recorded predecessor and native lifetime lease, and remain available to Stop. The controls reject early abort,
a timeout report and changed lineage.

A separate LAB-0405 arm cancels an unadmitted Start while the exact disposable repository's real
Git identity read has completed and the lab briefly holds delivery of its successful exit. The
installed composer must abort the original browser request. The server must release its request
lease, record `start-abandoned` and leave no admitted run or provider turn. Releasing the same
read while the browser stays connected must admit a native run and fail the cancellation oracle.
All three arms and their negative controls passed on installed npm 1.7.0 in both macOS arm64
themes under lab version `1+a7785a084e7c5f1f8efd98226dab0dd885fe84c447200e2f409e99e925dac588`.
LAB-0407 also covers a Resume queued during native Pause reconciliation. Releasing the held
response without stopping must admit that Resume. Using Stop first must suppress the Resume and
leave the run terminal without a new warning. Both cases and their controls passed on installed
npm 1.7.0 in both macOS arm64 themes with lab version
`1+829a62f4d1c6c7ffae77da3a5ebc4a60c2545eb92a7313e89d2b5602d84fe944`.
An interrupted run needs no acknowledgement since 1.8.0. The LAB-0405 Retry arm and LAB-0005 expect
the successor to name `interrupted-run`, so they apply to 1.8.0 and later. To replay them on an older
release, use the lab version named in its receipt. The changed cases still need a native macOS run.
Windows and the 32/33-slot native Pause gate in LAB-0179 require separate proof.

### LAB-0004 separate approvals across a browser reconnect

In Ask for approval, an installed native task requests two separate edits to disposable tracked
files. Approve the first reviewed file once. Reopen the browser on the same live run while the
other file still has its own pending decision, verify that review again, and deny it. Match both
decisions and their native resource witnesses. Require only the first file to change and keep the
original Git commit. The first approval must fail verification when substituted for the second.
The named loopback model supplies the two tool requests. Installed npm 1.7.0 passed both macOS
arm64 themes and the controls under lab version
`1+8a0d4e871e7e21be9a0238d0b16432cff1ff3e59be602322a60fecff21bd78fd`.
Both receipts report two decisions, one approved edit, one denied edit and one changed file.
Windows remains open.

### LAB-0005 recovery Retry across paired views

Restore the same interrupted predecessor in two ordinary tabs of the installed Workbench.
Release both genuine Retry requests without changing either payload. Require one accepted
successor, one correlated active-run conflict, one native lease and one successful terminal
result. The named loopback model requests one write to a disposable file and the Workbench
shows its approval. The lab checks the exact new file and rejects evidence of a second
successor. The predecessor was interrupted before native spawn. A running predecessor's
process-tree exit, separate browser profiles and Windows remain open.
The installed npm 1.7.0 receipt at the same lab version passed both macOS arm64 themes and the
controls, with both Retry requests and exactly one successor, conflict, native lease, terminal
success and file effect per theme.

```sh
node "$lab/qualify.mjs" cases --case LAB-0005 --artifact "$PRIVATE/candidate/artifact.json" \
  --out "$PRIVATE/workbench-retry-race.json"
```

LAB-0356 holds two selected stdio test servers at distinct points in the installed macOS
managed MCP startup. The visible count falls from two to one before the first prompt can reach
the named loopback provider. A second run must settle on Stop while both gates are closed.
The provider observation and final process check rule out a late prompt and a surviving
fixture process. The Windows direct provider and first-turn tool use need separate evidence.

The December 21 night run passed LAB-0356, LAB-0357 and the LAB-0405 Start arm in light and dark on macOS
arm64 with all negative controls. It used the installed npm 1.7.0 artifact
`bb83985460fc23254cbea833815361e10b0c7c9a0e55376a9e365a8d4387b70b` and lab version
`1+e33601b47afdfad92c3c587f91742df6c0b65197de0d5229053a49a1dce8c57f`.
LAB-0406 and LAB-0407 also passed in both themes with their negative controls on that artifact under lab version
`1+ec17025cfe64e29dad8642983f6d6d5daf042071b9221dddb7344aa90f2ea4d5`.
The full LAB-0405 Start and Retry case passed in both themes on that artifact with all its
negative controls under lab version
`1+d502a8740b74cd8c62f0f06bb4b478c09dd8f6cbdc32a09c254bc111d45bfb21`.

LAB-0415 failed in both macOS themes on the same installed npm artifact. A passive read for an
inactive model inherited the selected model's pending verification disposition. An earlier LAB-0416
revision failed before it could close the Workbench. After resolving the scoped frame locator, the
independent night run reproduced the readiness issue in LAB-0415 and the extra basic-chat check in
LAB-0416 in both themes under lab version
`1+26dd1630ad318d199619cab0762c50c0ea18a9b24ba666ae86c3917c1b28fb88`.
[Review follow-ups](https://github.com/oscharko-dev/Keiko/issues/4931)

### LAB-0429 installed agent-choice logging

Select Plan and then Build in an idle installed native Workbench. A named loopback model serves
readiness. Both buttons must show the selected state. Match each acknowledged diagnostic POST to
one body-free info line for the same document, retaining the observed order. The genuine Build
response and its journal record must fail the Plan verifier. The installed npm 1.7.0 artifact passed
in Light and Dark on macOS arm64 with lab version
`1+f0e882b7087803cf540964853fcd2ac5c1c7058b5131fea0d3ca79a39ccb0080`.
Trust binding, decision jumps, review counts and Windows need separate proof.

LAB-0438 discovers a disposable primary agent from the active repository of a native Workbench
run. After a real Pause, select the agent through the installed UI and match its acknowledged
diagnostic to an info journal entry using only the closed `custom` disposition. The actual Build
selection and either injected private marker must fail the respective verifier. The case uses a
named loopback model to hold the native turn and verifies Stop drains it. Installed npm 1.7.0
passed both selections and their controls in both macOS arm64 themes under lab version
`1+e9232690065cbc687092724b6a2330f66c20b5f9504980753c5d29c3d055bc6e`.
Running a follow-up with the custom agent and Windows require separate evidence.

### LAB-0412 customer memory admission · Package 2

On the shared larger Mac, place
`{"kind":"simulated-macos","assignmentBytes":34359738368}` in an owner-private
`memory-host.json` outside the checkout. The installed BFF measures a 32 GiB total and caps
its available-memory view at that capacity. The native pressure signal and readings below the
cap come from macOS. A separate resident workload allocates 2 GiB for an IntelliJ-sized IDE,
1 GiB for the browser footprint and 1 GiB for Teams. Chromium also drives the installed UI.
The receipt shows both the simulated capacity and the real host readings.

The lab's disposable pressure process allocates touched memory in bounded increments. It
establishes normal pressure at 28–29% of the customer capacity and separately waits for a
real macOS pressure warning. It releases its allocations on recovery or case exit and stops
on critical pressure or safety bounds. Run this profile in an exclusive governor slot after
the release test frees the machine.

A physical 32 GiB Mac can use `{"kind":"physical","idePid":1234}`. A verified 32 GiB guest
uses `{"kind":"verified-vm","idePid":1234,"vmAssignmentBytes":34359738368,"vmAssignmentVerified":true}`.
For either, keep the identified IntelliJ process resident and use the external phase controller.
For each new `phase-*.request.json`, establish the requested phase and write its nonce followed
by a newline to the same basename with extension `.ready` in an owner-private file. A
`recovered` request with a trial ending in `-cleanup` must release the load even after a failed
observation.

An owner-private profile declares `schemaVersion: 1`, `provider: "litellm"`, an HTTPS `baseUrl`
ending in `/v1`, `modelId`, `contextWindow`, `maxOutputTokens`, and
`deploymentIdentitySha256`. Compute the latter from the designated deployment's
`x-litellm-model-id` response header. The optional `keyHeader` is `authorization` or
`x-litellm-key`. Supply the corresponding `KEIKO_MODEL_<ID>_API_KEY` in the parent environment.
The installed app sees a one-run loopback relay key. Only the relay sends the remote key over
verified TLS to the exact endpoint. It checks LiteLLM's call and deployment headers and forwards
the response without storing it. [LiteLLM response headers](https://docs.litellm.ai/docs/proxy/logging)

```sh
KEIKO_CUSTOMER_MEMORY_PRESSURE=1 node "$lab/qualify.mjs" cases --case LAB-0412 \
  --artifact "$PRIVATE/1.7.1/artifact.json" --previous "$PRIVATE/1.7.0/artifact.json" \
  --profile "$PRIVATE/customer-model.json" --evidence "$PRIVATE/host-evidence" \
  --out "$PRIVATE/customer-memory.json"
```

Package 1 refuses LAB-0412. Run the command from package 2 on, and alone on the machine.

Both artifacts are pinned by published npm integrity and must complete an installed baseline
through remote LiteLLM. At low available memory and normal macOS pressure, 1.7.0 must queue and
1.7.1 must admit and finish without a memory wait under a comparable or tighter observed window.
A real macOS warning must queue both releases with the visible memory hint and zero remote
requests for that turn. After release, the same correlated Start must finish without a second
browser Start. The receipts validate OS-available memory, free pages, pressure and workload
residency before and during each trial. They also record the installed BFF's admission reads,
including the real macOS pressure value consumed by 1.7.1. The December 21 night invocation
stopped at argument validation with `invalid-previous`. Both installed artifacts are prepared.
The comparison requires the designated remote LiteLLM profile and in-memory credential.

### LAB-0415 selected model readiness

Use the installed Settings and Workbench with two named deployments on a scripted loopback
gateway. Activate one model through Settings and hold the provider request from Check tool
calling. Observe the selected Workbench's pending state and both exact-model readiness replies.
The inactive peer must return its own conversation state while the selected check remains held.
After releasing it, verify the product's readiness reread and the matching Activity Log.

The controls substitute the peer's reply, remove an observed readiness scope, introduce an
unexpected peer probe and leave the selected model pending after settlement. The inactive peer
uses the paired browser's BFF connection because the Workbench picker offers activated models.

### LAB-0416 activated models and LAB-0417 model selection

The installed Settings, Chat and Workbench share one named loopback gateway with three
deployments. Activate two through Settings. Verify that a better-ranked inactive model is
absent from both pickers. Send a Chat turn and finish a native Workbench Start through the
selected deployment. Check the observed gateway calls for a basic-chat check during each
ordinary selection and use.

For LAB-0417, compare passive window open and restore with an actual picker action. Hold
the provider's capability reply while Start is waiting and select the other active model.
Require the cancellation notice, preserved draft and no native run for the obsolete request.
The controls substitute a probing passive read, the wrong model identity, missing cancellation
evidence and a leaked run. The expired tool proof currently disables Start in the installed UI.
The cancellation arm needs a supported state where Start can enter its model wait.

Installed npm 1.7.0 on macOS issued an extra basic-chat request during the explicit Workbench
tool proof in both themes. Passive open, join and reopen passed before the explicit picker in
LAB-0417. The independent night run reproduced the extra probe in both themes under lab version
`1+554ef14b243b23c7a339efce26b72181916a49532579a0b99a9d102099aed6b6`.
Successful native Start, the pending Start cancellation arm and Windows remain open.
[Review follow-ups](https://github.com/oscharko-dev/Keiko/issues/4931)

### LAB-0426 refusal after model deactivation

An enabled Start in the installed Workbench sends a repository-bound request. The browser
holds that request while a separately paired Settings session deactivates the single model.
The original request then goes to the installed server unchanged. The case requires HTTP 409
`CODING_RUNTIME_MODEL_UNAVAILABLE`, a correlated Activity Log refusal, an idle Workbench,
the preserved draft, the activation hint, and zero requests to the loopback provider.
The refusal event identifies the attempt. The paired browser must obtain 404 when it looks
up that ID in the runtime ledger. The request's admission lease must settle without minting
authority or acquiring a run-scoped lease.

The active control forwards an equivalent Start in a fresh installed session. It requires a
native run record and one dispatch of the original task to the same named loopback fixture.
That genuine successful reply must fail the refusal verifier. Both macOS arm64 themes passed
against installed npm 1.7.0 under lab version
`1+42426248c6183925a01f7843ec112146746e0af91f65878e3f386791315d7b8e`. Windows remains open.

```bash
node "$lab/qualify.mjs" cases --case LAB-0426 \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/workbench-model-refusal.json"
```
