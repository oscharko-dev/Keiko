# Installed release checks

The [installed checks](entries.json) extend the [instrument register](../register.json).
Run `npm run check:instrument-register` to validate both files and list their instruments.
The command and the qualification check both catch missing entry points and duplicate IDs across
the two files. The register's release check applies to every release-critical entry in either file.
[The package 1 scope record](ownership.md) is a dated note of the cases left out and why. It is not
kept up to date; the case selection of `qualify.mjs` decides what runs today.

These commands use `qualify.mjs`. The older npm command that invokes
`scripts/testing/release-lab/run.mjs` is described in [the release lab](../../release-lab.md). Do not combine capture
replay and installed checks in one receipt. Supply only the inputs consumed by the selected suite.

## Prepare candidates

Use the repository toolchain and a private, disposable directory outside the checkout.
Build the packages first. Use a fresh output filename for each result. The examples below use a POSIX shell and also run from Git Bash on Windows with native Node paths.

```sh
npm run build:packages
lab=scripts/testing/release-lab
node "$lab/prepare-artifact.mjs" --from npm 1.6.0 --out "$PRIVATE/candidate"
node "$lab/prepare-artifact.mjs" --from npm 1.5.18 --out "$PRIVATE/fixed"
node "$lab/prepare-artifact.mjs" --from npm 1.5.15 --out "$PRIVATE/affected"
node "$lab/qualify.mjs" calibration --affected "$PRIVATE/affected/artifact.json" \
  --fixed "$PRIVATE/fixed/artifact.json" --out "$PRIVATE/pdf.json"
```

The calibration needs the original installed PDF case to reach the specific missing-answer assertion on 1.5.15 and pass on 1.5.18. A launch failure, timeout outside that assertion or green result on the affected build fails the calibration. The scripted provider limits this evidence to the document-to-answer path. Repeat it after changing the instrument.

## Run selected checks

Package 1 includes the installed evidence completed so far, the contractual coverage
check and lab repairs. Versioned historical results remain scoped to their original artifacts
and controls. Confirmed product failures remain selectable and red, with the findings recorded
in the daily review follow-ups, mainly [#4931](https://github.com/oscharko-dev/Keiko/issues/4931)
and [#4905](https://github.com/oscharko-dev/Keiko/issues/4905).

Package 2 owns the remaining capture-only publication and Workbench cases, unfinished Chat
retention and purge, repeat native opening, the customer memory comparison and the unqualified
native Windows and Linux paths. Package 1 rejects those selections. Procedure notes for those
cases describe the inputs needed for their future qualification.

```sh
node "$lab/qualify.mjs" cases --case LAB-0383 --out "$PRIVATE/selection.json"
node "$lab/qualify.mjs" cases --case LAB-0025 --case LAB-0148 --case LAB-0381 \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/recovery.json"
node "$lab/qualify.mjs" cases --case LAB-0029 --artifact "$PRIVATE/candidate/artifact.json" \
  --previous "$PRIVATE/affected/artifact.json" --out "$PRIVATE/history.json"
node "$lab/qualify.mjs" cases --case LAB-0149 --case LAB-0150 \
  --artifact "$PRIVATE/candidate/artifact.json" --previous "$PRIVATE/fixed/artifact.json" \
  --out "$PRIVATE/upgrade.json"
node "$lab/qualify.mjs" cases --case LAB-0011 --case LAB-0027 \
  --profile "$LAB_PROFILE" --artifact "$PRIVATE/candidate/artifact.json" \
  --out "$PRIVATE/local-model.json"
node "$lab/qualify.mjs" cases --case LAB-0009 --profile "$LAB_DUAL_PROFILE" \
  --artifact "$PRIVATE/candidate/artifact.json" --previous "$PRIVATE/fixed/artifact.json" \
  --out "$PRIVATE/model-activation.json"
```

The packaged UI cases run twice with fresh state, once per theme. The browser uses Chromium.
[Chat and gateway checks](chat.md) require a dedicated loopback test deployment for inference.
The [Workbench](workbench/README.md) and [publication](publication/README.md) drivers have distinct capture requirements. Use only disposable test state. Keep private captures and model configuration outside Git.

## Interpret results

Exit 0 requires the complete requested scope to pass. Exit 1 indicates an unsuccessful result. Exit 2 indicates no trustworthy result could be produced. The receipt names the instrument and binds its source, compiled helpers, contract inputs, host platform and architecture. Installed runs additionally fingerprint the package and dependency lock. Build the checkout's workspace packages before running a qualification command. Keep each receipt with the exact instrument revision used to produce it.

When a run ends with an error or a case fails, the runner keeps redacted messages, stack traces and nested causes in a local
`<out>.errors.json` sidecar. Keep the output directory private and outside the checkout.
On macOS and Linux, a receipt in an owner-controlled directory that other accounts can read
gets its sidecar at `<out>.diagnostics/failure.errors.json` inside a new owner-private directory.
Use the main receipt for sharing results. A `tier` or `findings` run that completes with failed tests
has no sidecar. A `tier` receipt lists the outcome of each test, a `findings` receipt has one row per
customer issue.

A receipt of the `cases` command names an instrument of its own only for a single case listed in
`selectionHeaders` (`qualification/installed.mjs`). Every other case, and every `cases` run of several
cases, is recorded under `release-lab-selected-controls`, also when `entries.json` describes a narrower
instrument for that area. The uf-4757 calibration of that instrument covers the PDF assertion only, not
those cases.

```sh
node "$lab/qualify.mjs" tier --scope selection --grep uf-4757 \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/selected.json"
node "$lab/qualify.mjs" tier --scope catalogue \
  --artifact "$PRIVATE/candidate/artifact.json" --out "$PRIVATE/catalogue.json"
node "$lab/contracts/audit.mjs"
```

The default tier scope requires catalogue completeness. It discovers all variants, separately lists the selected group and checks the actual results against both sets. An empty goal, partial catalogue entry, absent variant or skipped case prevents completeness. A filtered smoke pass qualifies only the selection. Tier 1 has a scripted provider and may substitute other operations. No tier receipt establishes native platform parity.

The [contract audit](contracts/README.md) is a separate manual step of release qualification. No workflow and no `qualify.mjs` receipt runs it. It checks case bindings against the reviewed files. An uncovered promise fails it even when a smaller selected suite succeeds. The root Vitest suite runs only the controls that prove the checker rejects bad evidence.

## Customer reports and archive comparison

Use `findings` with the current installation and a freshly calibrated receipt. Each named report needs
a matching calibration and a successful run on the candidate. At present only the PDF case has a
historical pair. The report therefore fails overall while other cases lack proof.

```sh
node "$lab/qualify.mjs" findings --artifact "$PRIVATE/candidate/artifact.json" \
  --receipt "$PRIVATE/pdf.json" --out "$PRIVATE/findings.json"
```

[Folder checks](folders.md) use the portable and folder ZIPs independently of the installed npm check.
LAB-0056 uses a real folder watcher, a disposable directory alias and a delayed response from the
installed server. It checks Back and Forward navigation, the selected preview and acknowledged Chat
source. A stale selection and a missing supersession event must each fail qualification.
The directory case also holds a real parent response while the first child resolves a retargeted
alias, checks a superseded same-root listing and a response delivered after window close, and counts
identical outstanding startup reads from two Files windows.

LAB-0238 uses the installed Files dialog and Editor folder field with a disposable Git repository
and an ordinary folder. It checks the visible names and saved root bindings, the 100-entry history
boundary, the next visit, and body-free navigation stages joined to the exact root and child
reads. A separate arm restores a task-bound
Files window and switches between two actual managed Git worktrees through the primary Workbench.
The installed server must return the new root and its witness file. Back and Forward must both
clear in the original window after the product rechecks read authority. The controls retain each
history direction independently, restore an old-root entry or replace the window frame.
The npm 1.7.0 release passed manual folder entry and the 100-entry boundary in both themes on
macOS. In both themes the managed-worktree switch showed the new root and an old directory entry
in the original window. Back and Forward after the switch and Windows still need passing evidence.
[Review follow-up](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7898957142)

LAB-0434 independently verifies the installed manual Files dialog and Editor folder field. It
binds the title and saved root to the actual lists, checks Back and Forward, and verifies the 100th
history entry and the next visit. The controls break the exact root or child read's correlated
stage or insert fixture content into the journal. Both themes and the controls passed with npm
1.7.0 on macOS arm64 under lab version
`1+f72adc79a68c468023e120058416c6147cc20cb9ac695ac9b17ceeb43f839655`.

LAB-0056 failed the same-root return in both macOS themes on installed npm 1.7.0. The light
theme reported that the fresh, correlated navigation response was superseded while a retired
row stayed visible. The dark theme showed the fresh row, then published the retired
row when the earlier response arrived. Both observations use lab version
`1+4b454bbf92139a11e7280921cbfc148b0976bc6ec036def34aed5988a7b4b838`.
[Review follow-up](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7901397683)

LAB-0410 passed in both macOS themes on installed npm 1.7.0. It verified the ordinary synthetic
AppData folder, the already-read declaration, the authenticated unread declaration after the
default follow-up, and the correlated scope notice in the reader from the installed artifact.
Its receipt uses lab version `1+9c8e8d33e770da903beea8f3114699d6c554a1e84a7de3428c84d7151dd37866`.
Windows and the pinned-folder notice remain open. On Windows the case needs a temporary folder outside
AppData, because the default one already lies inside AppData.

LAB-0076 holds a grounded request while another paired browser restores the same Files connection
and then changes it. The restored edge joins the prior client acknowledgement. Changed peer
navigation must cancel exactly one generation under the peer PATCH correlation and close the
held provider response. After restarting the same server state, both paired contexts cold-load the
original Chat windows, verify the mounted turns against new history responses, and reject a stale
turn rendered before the response is released. All four replay variants check for duplicate Chat
requests. The two ownership variants require a fresh acknowledgement under the scoped read
correlation. Installed npm 1.7.0 on macOS passed both themes and the negative controls under lab
version `1+62336087c72f38ca8a742338e3fbda4f0c5d7d79ed85c698591dbfadaece1392`. Windows remains open.

LAB-0428 replays an actual workspace revision with a new selected file and the previous opaque
fingerprint. The installed browser cancels the exact held grounded turn before the scope write
settles, keeps the draft, and persists the new acknowledgement. The other Chat's scope and
history remain intact. The unchanged replay completes its original turn and must fail the
changed-scope verdict. Both themes and the controls passed on macOS arm64 with npm 1.7.0 under
lab version `1+141ad899548fbcfe1d17aa1c5794e2ec9944b8fe13e5868d7d334f54824f6541`.
Windows remains open.

## Compare two installed Chromium runs

Supply the exact same UI case IDs used for both trusted receipts. The comparison rejects an extra,
absent or duplicate row, a missing theme, a different tarball or deployment, a stale lab version and
a skipped control. The digest of the installed CLI, UI, vendor payload and manifest must match. Only the digest that includes the platform-specific lockfile may differ. The comparison tests its own
missing-row control. It does not authenticate the hosts or prove default browser or native folder behavior.

```sh
node "$lab/qualify.mjs" pair --case LAB-0148 --case LAB-0381 \
  --mac "$PRIVATE/mac.json" --windows "$PRIVATE/windows.json" --out "$PRIVATE/pair.json"
```

## Rehearse release measurements

Run LAB-0081 with the final checks. It runs each of the four automated performance gates once
and independently checks verification dates and release status. A provisional or expired
instrument blocks the rehearsal even when the automated result passes. The controls include
an expired reference, a provisional reference and a failed gate. The receipt is written on
a failed judgment too. A missing register entry or changed gate command stops the run.

```sh
node "$lab/qualification/rehearsal.mjs" --out "$PRIVATE/rehearsal.json"
```

## Independent Files updates

LAB-0057 holds two outbound scope requests from distinct conversations on one installed desktop.
A controlled transport failure affects the first. The second proceeds through the real server.
Both provider requests must be active before the scope change cancels them, before their first
response bytes. The test requires distinct UI states, preserved drafts and confirmed canonical
scopes across reload. A retained acknowledgement with the correlated apply event removed must
fail. Model timing uses a loopback mock.

The same-Chat case forgets an ambiguous failed connection while a second source's confirmed
disconnect request is held. The failed owner must release, the other pending owner must continue
to refuse sends, and the original draft must send through the real grounded route after settlement.
Forgetting the edge before its failed owner settles must be refused. LAB-0433 exercises that control
before an ordinary Files navigation on the second source. The installed npm 1.7.0 artifact still
failed with `files-forget-queued-behind-unrelated` on macOS arm64 in both themes. Its receipt uses lab
version `1+f7927465208bf30a187725480dd9c06adaff6177e21bd902104221b48b0a502f`.
[HIGH follow-up](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7890686619)

LAB-0431 runs the initial bind, equal-root recovery, settled-owner retirement, successful late
compensation and failed late compensation in independent installed state. The original draft
must send once after a successful initial acknowledgement. The actual failed rollback must
retain the scope and keep Send blocked. Each compensation outcome must fail the other verdict.
All five arms and controls passed in both themes on macOS arm64 with npm 1.7.0 under lab
version `1+25485d564508ca5395e965383d8b4b7efd92a7fc6c5aeb314bc348b7a93544fb`.
Windows remains open.

LAB-0437 holds delivery of the installed BFF's committed Create Chat response. Binding Files
while the Chat is opening must display the ready-Chat hint, leave the scope untouched and
publish no connection. After release of that exact response, the same Chat must bind through
the Files picker. A browser observer retains any permanent connection published while creation
waits, even if it is removed before the response arrives. The actual Files-to-Chat connection
must fail the refusal verifier. One named loopback inference establishes model readiness.
Both admission phases require zero model inference. Installed npm 1.7.0 passed both macOS arm64
themes and the controls under lab version
`1+e8077759d3be27a100c8f435d830aeb79b752246e7655ba96f8dcac9d1053bab`.
The separate runtime fallback for an absent live Chat ID and Windows remain open.

## Connected-source admission

LAB-0033 reached the default Files source boundary on installed Keiko 1.6.0 in Chromium on
macOS Light. The case admitted 15 and 16 sources, rejected source 17 in the interface and
observed an unchanged list in the server. The subsequent grounded answer did not arrive within
the existing test deadline. The December 21 npm 1.7.0 run reached the same default boundary in
both macOS themes and stopped at a stale single-source label assertion. The driver now checks the
shipped Multiple sources label and tests the default and smaller configured limits independently.
It also tests the server refusal across real folder scopes and a draft Knowledge Pod at both
limits. Use an installed artifact and a local model profile with one Chat model and a configured
embedding capability. Draft Pod creation uses configuration alone.
The later installed 1.7.0 replay reached the grounded send but observed no Chat request in
either macOS theme under lab version
`1+a84ce819f7aa65525a570690c99ff328c2db85c7176bfab507ec8129962d45a1`.
The next run raises the exact Chat frame and confirms the focused composer before the visible
Send action. A missing answer fails the run at its existing deadline. The receipt distinguishes a missing
send, wrong route, missing Chat synthesis witness and a synthesis whose answer is still
outstanding. It stores the timeout cause in the private diagnostic sidecar.
The next installed run recorded no trusted click or submit in either theme because the workspace
frame clipped the Send target in the lab arrangement. The driver now expands the Chat through its
visible full-screen control for the Send action and restores it before testing slot reuse. The
missing answer remains a finding under lab version
`1+c5ec443d7bf639d707760edfb2bcfa812377a38665994da612993a8d05ff89c6`.
The full-screen replay on installed npm 1.7.0 passed both macOS arm64 themes with real local
inference under lab version `1+84f5fa443c787b359edf13d711e70126a1dd836a0ca3a19f73b61bd9c0f4be7b`.
It recovered the grounded reply and slot reuse at both limits within the original deadline, with
all controls. An independent night replay of the same driver still recorded the workspace frame
intercepting Send in both themes under lab version
`1+146f49a2437113eb8db788cacf040cabbb4ae520ad6c2f68076d33ec0cfe6375`. LAB-0033 now uses the
installed composer's Enter action and requires a trusted key event, an exact request and a grounded
reply. The installed Enter replay on npm 1.7.0 reached the real model with the selected source in
both macOS arm64 themes, then failed at the original answer deadline under lab version
`1+196f37deb29fb04a3e96851520eb0f67dbf87f98390c93cd3de95023bef6f3ff`. That replay remains red.
Pointer action in the night arrangement and Windows remain open. [Case driver](../../../../scripts/testing/release-lab/files/source-limit.mjs) · [Initial finding](https://github.com/oscharko-dev/Keiko/issues/4931#issuecomment-7902671715)

## LAB-0421 clean checkout prerequisites

LAB-0421 uses the original v1.7.0 CI jobs and portable staging jobs on the same Git tree.
Under `ci/` and `portable/`, save each original Actions `run.json`, complete attempt-one
`jobs.json` and GitHub Git commit response `commit.json`. Supply the pinned USearch and
ripgrep provision directories under `provisioned/`.
The lab checks the hosted locked install, builds, typecheck, lint, formatting, architecture
gate and all six package test shards. It loads the real provisioned addon and runs the
real provisioned executable. A missing native file or provisioning step or a changed Git
tree must fail. [CI run](https://github.com/oscharko-dev/Keiko/actions/runs/50643209520) · [Portable run](https://github.com/oscharko-dev/Keiko/actions/runs/50647984814)

A fresh macOS arm64 checkout at `000e97a77a800255407887da843c078441e651c3` ran literal
`npm install` followed by both native provisioners, build, typecheck, lint, formatting
and both architecture checks. LAB-0421 loaded the provisioned USearch addon, ran the actual
ripgrep executable and passed its missing-file and provisioning-step controls. The same
checkout then ran the normal root test entry on the provisioned addon:

```sh
npm test -- packages/keiko-local-knowledge/src/retrieval/usearch-ann-index.test.ts --maxWorkers=1
```

Nine cases passed, the Windows-only warm-cache re-verification case was inapplicable, and the
checkout remained clean. This establishes the local prerequisite sequence on macOS arm64.
The separate full Vitest invocation at the same commit used a different checkout with the
two reported failures in the Editor positive control and the feature-contract guard.

| Private receipt                                     | SHA-256                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Ordered install, provision, build and check results | `76062aa8c651adffbf27999ba2f861a0db531c27a82399f2a1fbd571f27df014` |
| Architecture results                                | `5aa9050bf8e37d5d364978c73a5a0b2ee4b456c7cb38d4e7708d5fc86f7a8f7f` |
| LAB-0421 native execution and controls              | `90aad06d325d0bf13c15fd988315235af6d0592742ee5aa2195e593d8877a276` |
| Root test invocation on macOS arm64                 | `e72caf73e98f8bda771747956f4de2e12f74b70ddfb2920abfae5bf6bd3821af` |

## LAB-0425 Voice answer preparation

Run the case against an installed package in Light and Dark. Enter Voice dialogue in an
ordinary Chat and in a Chat grounded in a disposable local file. A virtual microphone supplies
the signal to Chromium's recorder. Named loopback Chat, transcription and synthesis providers
return controlled answers and PCM. The installed browser, BFF, canonical Chat and speech paths
handle both turns. The browser keeps both brackets in the ordinary answer and removes the grounded
citation. The BFF omits the remaining singleton numeric marker and preserves the grouped values at
the synthesis provider. The grounded transcript requests a fact from the connected file. The
stored answer must cite that file on the line supplied to the model. The bracketed file reference
survives speech preparation, while the clipboard case checks its normalized spelling.

Require one preparation line and one finished synthesis under the browser request correlation.
The controls change the correlation, remove the stored citation, alter the marker count or
synthesis input, and add answer material to an Activity Log observation. Each must fail. The
receipt contains marker counts and the package identity.
Both themes passed with the installed npm 1.7.0 artifact on macOS under lab version
`1+62336087c72f38ca8a742338e3fbda4f0c5d7d79ed85c698591dbfadaece1392`.

## LAB-0427 Voice queue suspension

Record a turn through Chromium's virtual microphone and deactivate the selected model through
Settings while the browser holds delivery. Use the installed UI and BFF with named loopback Chat
and speech providers. Require the same buffered turn across the bounded readiness refusals,
visible Retry and Discard controls, and a single delivery when the person reactivates the model
and chooses Retry. The healthy arm keeps the model active, delivers the recording once and
rejects the refusal verdict.

The installed npm 1.7.0 run on macOS arm64 failed the suspension assertion in Light and Dark.
The first correlated HTTP 400 ended delivery and left no Retry or Discard on the queued turn.
The transcript remained visible and was saved. The healthy arm delivered exactly once in both
themes. The receipt binds lab version
`1+9d016188e6a5a06399f0e233823c507e566431c33e29763e9f9f05f8462e8478`.
The independent night replay failed at the same point in both themes under lab version
`1+e59fc696efb4d86db6d8913422bd60c2d10bf779160a7b469bb426a7020bfd21`.
[HIGH follow-up](https://github.com/oscharko-dev/Keiko/issues/4931#issuecomment-7902671715)

## LAB-0060 installed gateway retries

The named loopback proxy forwards to the configured local model and injects HTTP 429,
HTTP 503 and a reset before headers. The installed browser must complete one turn and match
stream usage to the server's correlated Activity Log. A refused response and a reset after
the person receives content must end with one terminal error and no replayed or saved answer.
The lab reads the stream the browser received: a copy of the request's own response up to 1.8.0,
and over DevTools the frames of the page's one turn stream in later releases.
Installed npm 1.7.0 passed both macOS arm64 themes with the real local model and all controls
under lab version `1+c5ec443d7bf639d707760edfb2bcfa812377a38665994da612993a8d05ff89c6`.
The grounded retry checked retrieval usage before synthesis and matched the response pack to the
failed request's reserved output and the successful request's measured output. An independent
night replay timed out in both themes waiting for the visible prefix before injecting the
post-content reset, under lab version
`1+26dd1630ad318d199619cab0762c50c0ea18a9b24ba666ae86c3917c1b28fb88`. That run provides no
post-content reset or later grounded accounting result. Windows remains open.

## Installed model settings

LAB-0304 passed all six tool-readiness verdicts and LAB-0305 passed the named timeout,
concurrent Chat turn and disconnect checks. Both negative controls passed in Light and Dark on
macOS arm64 with the npm 1.7.0 artifact (`bb83985460fc`). The versioned receipts are
`LAB-0304.r1.json` at `1+87d4e405573b` and `LAB-0305.r1.json` at `1+e33601b47afd`.
Windows execution is pending.
