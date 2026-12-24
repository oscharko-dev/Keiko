# Installed desktop recovery checks

Run the release checks with two distinct, prepared releases and a fresh receipt path. The current
checkout needs its package build and Playwright Chromium. The installed binaries, server, UI,
browser storage and offline support analyzer come from the selected installations. The launcher
uses the built pairing helper and sends a fresh secret on stdin. The browser never saves its
session to a report.

```sh
node scripts/testing/release-lab/qualify.mjs cases \
  --artifact "$CURRENT/artifact.json" --previous "$PREVIOUS/artifact.json" \
  --case LAB-0148 --case LAB-0149 --case LAB-0150 --case LAB-0151 --case LAB-0381 \
  --out "$RESULTS/desktop.json"

node scripts/testing/release-lab/qualify.mjs cases \
  --artifact "$CURRENT/artifact.json" --previous "$HISTORICAL/artifact.json" \
  --case LAB-0029 --out "$RESULTS/history.json"
```

Use 1.6.0 with 1.5.18 for the first command and 1.5.15 for the historical upgrade. Both
1.5.18 and 1.6.0 use schema 106. The migration case requires a real earlier schema, such as
schema 87 in 1.5.15, with two or more pending steps.

The runner repeats each case with light and dark themes. Run it on each target platform. A pass
applies only to the recorded artifacts, browser and host. Synthetic projects, SQLite stores,
browser profiles and reports are disposable. No prompts, report bytes, local paths or server logs
belong in the receipt.

Skipped: LAB-0148 — Windows UTM startup timed out (OSStatus -1712). The guest did not boot and no Windows receipt was produced.

Skipped: LAB-0381 — Windows UTM startup timed out (OSStatus -1712). The guest did not boot and no Windows receipt was produced.

| Case     | Required observations                                                                                                                                                                                                                                                                                                                                                             | Control                                                                                                                                                                                                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LAB-0029 | Populate the previous release’s store with versioned replies, an attachment, a checkpoint, drafts, a deleted chat and a pending turn. Interrupt the installed migrator in a separate process during the second step on a copy. Check rollback and two successful restarts, then open the restored chat and append a reply.                                                        | Edit the restored reply. The earlier checkpoint must be rejected for the new revision. A second pending turn also fails comparison.                                                                                                                                                |
| LAB-0148 | Interrupt the installed runtime chunk after a real layout change. Enter the exhausted watchdog screen, restore the chunk and click Reload Keiko. Open and close Settings and send a Chat message. Require a rendered and persisted answer.                                                                                                                                        | Reload during the continuing outage. The repeated alert must fail the same recovery assertion.                                                                                                                                                                                     |
| LAB-0149 | Let the previous shell register its worker and control a navigation. Change the installed release at the same origin. Interrupt an uncached candidate script in a second tab. Once connected, both tabs must match the candidate HTML and every executable startup script by digest, open Settings and retain only static cache entries.                                          | Put an actual previous script under a current chunk key in the worker cache. Verify the worker serves the earlier bytes to a controlled fetch and reject the stale digest.                                                                                                         |
| LAB-0150 | Download a causal report from each release. Stop both servers. Analyze each download with its own installed CLI and replay the older download with the candidate. Verify provider and client failures, select the exported ordinal and check the private export filename. Exercise the export limit flag and a valid gzip transport of exactly 10 MiB.                            | A missing CLI entry must fail analysis. Reject a local Support ID, a newer schema, file targets, inclusion flags, raw logs, legacy bundles, an oversized export flag, a valid gzip one byte over the transport limit and a compressed payload expanding one byte beyond the limit. |
| LAB-0151 | Fill a small retention pool using the installed incident writer, roll completed candidates over a live reservation, then hold all slots. Cancel one browser request. Run an installed CLI export alongside a browser report and hold a second CLI export across restart and browser regeneration of the original report. Validate the same transient failure in all four exports. | Release one lab-owned reservation and require the owner check to detect the loss. Replay the pre-restart report identity and require the regeneration check to reject it.                                                                                                          |
| LAB-0381 | Save and reopen distinct Chat and Files layouts in two stores. Hold a real workspace save from the open first tab until the second store is paired. Require the store-change response, automatic remount, correct rendered geometry and both original layouts.                                                                                                                    | Remove the second layout from disposable browser storage and reopen its store. The empty workspace must fail layout comparison.                                                                                                                                                    |

The default provider is `tests/e2e/support/model-mock-server.mjs`, an OpenAI-compatible loopback
fixture configured from `tests/e2e/fixtures/keiko.e2e.config.json`. Its deterministic reply and
provider error exercise the application transport. These cases do not qualify a live model.
The workspace check enables the product's normal server synchronization as in
`tests/e2e/workspace-performance.spec.ts`. It delays dispatch of the original request without
supplying its response. The two-version shell case explicitly enables the installed worker.
Only the shell case alters service-worker cache entries. Missing setup, a timeout and an unrelated
assertion failure cannot satisfy a control.

The quota setup uses the installed writer’s claim API to represent in-flight publications in the
private state directory, including the replacement slot. The quota fixture sets a shared 192 KiB
retention policy and 32 KiB segments.

LAB-0151 pauses the installed CLI immediately before its directory helper links the staged report.
The first pause spans a successful export from the UI. The second pause spans a browser request
cancellation, an installed server restart, regeneration of the original report and a workspace
reload. A lab preload holds the selected installed worker after it reads the report selection and
before it requests preparation.
Chromium aborts only after the route has recorded its start and the thread is held. The same thread
must exit, and the route must record cancellation under its original correlation. The exited thread
must fail the held-worker check. After re-pairing, the open Chat's original Support ID must still
select the same incident through **Regenerate report**. The report must come from the new server
process, with a different browser request correlation and report digest. The new download must
match that report's terminal event and retain the original transient defect fingerprint.

Each CLI pause checks the live reservation owners, the same private stage and byte digest
throughout, and no terminal event for the CLI export. Releasing the pipe lets the original helper run.
The published bytes must match the stage. Each completed CLI and browser attempt must name the
selected support ID, its own report digest and transient disposition under its start correlation.
The lab collects validated report events as the installed writers append them, across normal
segment rollover. The overlap check must reject the same CLI attempt once completed.

LAB-0029 checks an interrupted SQLite transaction in a copy, using an SQLite authorizer to terminate only the
short-lived migration process. It leaves the original store untouched.

For LAB-0148, clear the profile’s session cookies and independently restart the installed
server. Both transitions must deny a protected read until the original page redeems a new
launcher handoff. This exercises the session-loss response without waiting for the real idle
deadline. This boot recovery case uses the lab's launcher pairing helper.

## LAB-0147 observed macOS browser opener

Package 1 refuses this case. The procedure is for package 2.

Run the installed `keiko start` and `keiko stop` from a disposable project inside one macOS
Seatbelt sandbox. The `observed-macos-opener` control intercepts the real opener invocation at
the process boundary. Seatbelt denies the system opener and LaunchServices. For each accepted
invocation, the driver hands the exact private page to a tab in the same disposable Chromium
profile. The browser follows the installed product's handoff and redeems it through the real
pairing endpoint.

The first Start must connect the workspace. Open a Files window, maximize it and verify that the
BFF persists its layout. Repeat Start with no browser session and require the same launcher PID,
launch ID and BFF instance. Independently clear the session cookie and stop and start the BFF.
Each loss must require a protected read to fail and one click on **Connect browser** to restore
access. The existing page stays open and distinguishes the restart from cookie removal. The
original workspace and Files window must survive. An isolated request context must still be
denied while the paired profile works.

Use the full Chromium channel in headless mode for real tab activation. Disable Playwright's
focus emulation, switch tabs and require trusted blur and focus on the original document. Match
that page's approval GET to the expected unavailable or active state. The original document
stays open throughout both transitions.

The opener arguments must contain the expected executable, browser target and owner-private file
location. The HTTP bodies carry only the origin and launch outcome. The lab checks
the CLI output and Activity Log for pairing fragment and cookie markers. Force the observed opener
to exit with an error. The real endpoint must return a failed outcome, the UI must show Retry,
and the same private-read assertion used for successful recovery must reject the connection.
An opened response also leaves the protected read denied until Chromium follows the handoff page.

This scope leaves native browser selection and foregrounding, the natural expiry deadline,
`npm run dev:start` and Windows qualification open.

LAB-0381 also checks that a stored legacy window, camera and connections survive without being
replayed. Both stores retain the original Chat question, reply and project file after recovery.
Remove the unowned snapshot as a separate control and require the preservation check to fail.

LAB-0150 checks that the browser issues no report request or download before the explicit action.
It runs on macOS and Windows. Node’s permission model refuses the isolated export on Linux, so the
case stops there at once with `desktop-offline-export-host`.

LAB-0435 uses three independent installed sessions. The connected control saves a validated
report with correlated server evidence. The offline arm disables Chromium networking and
confirms a failed health request. The unpaired arm clears the session and confirms the real
BFF refuses a protected read. Both export through the visible report button and download a
local artifact. The installed analyzer must validate zero server records and the original
browser failure. The same check must reject the connected export.

```sh
node "$lab/qualify.mjs" cases --case LAB-0435 --artifact "$PRIVATE/candidate/artifact.json" \
  --out "$PRIVATE/limited-browser-reports.json"
```

The installed npm 1.7.0 run on macOS arm64 passed the unpaired and connected arms in both
themes. The cold offline arm stayed red in each theme. Chromium refused four same-origin
script requests after the click, and the browser made zero diagnostics report POSTs. The
receipt uses lab version `1+a7785a084e7c5f1f8efd98226dab0dd885fe84c447200e2f409e99e925dac588`.
[HIGH follow-up](https://github.com/oscharko-dev/Keiko/issues/4931#issuecomment-7903849360)
Check the downloaded bytes at Chromium’s configured destination before comparing the saved
copy, and reject a scripted second download. Browser file permissions remain the browser’s
responsibility. For the CLI file, the lab also applies Keiko’s owner-private reader, including
the Windows ACL check on Windows. The publisher itself reports inherited permissions there.
The browser blocks requests outside its installed origin during this exercise.

Use two releases with distinct registry identities. Each analysis must retain the report's
producer. The candidate must replay the earlier download with the same earlier registry,
artifact digest and defect fingerprint.

Repeat the candidate export and analysis under enforced network denial. Check the newly exported
file's owner permissions and replay it under the same restriction. Its defect fingerprint must
match the original download. The lab observes socket, datagram, lookup and fetch attempts on a
separate pipe. A control initiates a blocked fetch and must register the attempt before any traffic.
The installed directory helper inherits the restriction. The evidence covers the CLI commands and
observed Node APIs in the lab process. Reports, browser cookies and private contents never enter
receipts.

The analyzer and the Windows export run without Node network permission. Node 26.13.1 also refuses
the POSIX publisher’s descriptor-based permission change under its permission model. The macOS
export therefore runs under Keiko’s Seatbelt profile with loopback and resolver exceptions removed.
The profile denies networking and restricts file writes to the disposable directory and the null
device. Before the CLI runs, the kernel must refuse an ephemeral loopback listener. A macOS run
provides no evidence of Windows ACLs, helper compatibility or Windows network denial.
