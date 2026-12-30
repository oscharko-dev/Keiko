# Installed Chat and model checks

Pass a dedicated lab profile with one streaming Chat deployment, its deployment identity and loopback provider URLs. Keep it outside the checkout. Confirm the local gateway routes the deployment to the intended inference service. The operator owns that service. The lab records an identity digest, which cannot authenticate the service behind an operator-supplied gateway.

Package 1 refuses LAB-0023 and LAB-0038. For their later qualification, use a profile with connection settings and supply a `KEIKO_MODEL_<ID>_API_KEY`
environment variable for each provider. Uppercase the model ID and replace non-alphanumeric
characters with underscores. The runner gives the installed gateway a disposable local profile.

| Case     | What runs                                                                                                                                                                                                                        | Control and scope                                                                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| LAB-0009 | Activate two distinct deployments, restart the prior package, upgrade in place, send through both restored models, deactivate one, and restart again.                                                                            | Require distinct process histories, two selected-model replies and zero implicit readiness checks. A deactivated model must fail the active assertion. The profile names both deployments and the OS keychain stays off. |
| LAB-0011 | Send seven formats from the Chat picker and drag target. Compare per-file references with the request, saved answer and rendered answer after reload.                                                                            | Withhold the PDF while keeping the other files and question. A missing fact in any remaining file also fails the run. Workbench file delivery is outside this case.                                                      |
| LAB-0023 | Store two independent synthetic inventory documents with strict redaction enabled. Manually compact each turn, restart, ask follow-up questions and permanently delete only the first test Chat through the confirmation dialog. | Compare visible drafts with stored document context and both private indexes. Check the transmitted text at initial send and recall. Verify deletion scope and reject an injected marker in the log.                     |
| LAB-0026 | Hold a named loopback provider before headers and separately after a visible delta, then cancel and resend.                                                                                                                      | Observe provider closure and require exactly one complete successor across reload. An extra token and absent terminal event each fail the check. Tool interruption requires separate proof.                              |
| LAB-0025 | Clear a saved draft in a second tab while the acknowledgement is held. Exercise both conflict choices, restart and retry a stale revision.                                                                                       | Require the stale write to fail with 409. Reject a changed revision and a synthetic log disclosure. Only model activation uses a loopback mock.                                                                          |
| LAB-0027 | Exercise code units and UTF-8 bytes separately at the boundary, one below and one above.                                                                                                                                         | Remove and restore one character in the browser. Check the browser request, persisted prompt, editable refusal and a real reply.                                                                                         |
| LAB-0391 | Exercise 15, 16 and 17 plain text files and a last file one byte below, at and above the 65521 bytes left for it. Chat reserves 15 of the 262144 bytes for the marker.                                                           | Verify order and count in the browser request. Charge the marker once and reject altered or missing entries. The reply shows that the request was accepted. Stored and delivered documents are outside this case.        |
| LAB-0404 | Compare a scripted loopback Chat and a local inference profile on the same installed build.                                                                                                                                      | The scripted operation must succeed and its label must fail live qualification, which tests the classifier and not the provider. Verify the dispatched, streamed and completed operations under one correlation.         |
| LAB-0137 | Check Chat for page errors, console errors, severe accessibility violations and loss in the turn timeline.                                                                                                                       | A broken modal, a page exception and removal of the streamed event must each trip their own assertion. This result applies to Chat only.                                                                                 |

Run each selection against the matching installed artifact on macOS and Windows. A result from one host provides no evidence about the other. The exact model output and diagnostic payloads remain private.

The initial npm 1.7.0 night replay of LAB-0027 did not observe the expected saved reply within
30 seconds in either macOS arm64 theme. The revised case identifies the boundary and records
whether the verified wire request reached an event stream. The installed rerun passed the original
request, storage, reply and refusal checks and both negative controls in Light and Dark under lab
version `1+bf45cc455d59e300eee3f80380457ec337be586af57a6244308d6b2c6a676706`.

LAB-0023 pairs each attachment Chat with a plain control seeded through the store API with the
same visible messages and timestamps. The real **Compact context now** action must account for
the same number of rows in both Chats on the same deployment and charge for the extracted text.
The comparison requires at least one additional token for each repeated fixture sentence.
Substituting the plain compaction charge must fail. The case separately compares the message
meter estimates captured at first ingestion after collecting the restart, compaction and deletion
evidence.

In two installed macOS arm64 npm 1.7.0 runs, both themes reached the second recall
after the two ingests, two compactions, the restart and the first recall. Each second
recall received one correlated HTTP 200 event stream and logged provider stream start.
The expected eighth assistant reply and terminal event remained absent at the 30-second
deadline. The case retains the failure under `document-recall-reply`. Its transport
diagnostics now record closed stream events and counts of matching requests at the lab
proxy to distinguish a dispatch failure from an unfinished response.
The subsequent installed run in both themes recorded a single matching streaming request at
the lab proxy, with the expected document witness and an upstream HTTP 200. It still recorded
neither a terminal event nor the saved reply at the same deadline. The lab version was
`1+bdc813db1e98e92b47c4a99844379bc72669a678f4ba1c9fe3ab6e6c86e37786`.

LAB-0110 uses the real installed Settings, Chat picker and server with a named loopback model mock.
Hold a second readiness check at the provider, require a concurrent deactivation to return a
conflict, release the check, then deactivate in Settings. After restart the picker must exclude the
deployment. A request using the stale selection must fail before dispatch or persistence.

LAB-0112 starts an unverified Chat, opens Workbench, checks the passive profile and requires the
unavailable Start to preserve an unsent draft after reload. A stale Chat send must preserve
history. After explicit activation the lab sends
a real turn, then deactivates and restarts. A refused regeneration must preserve the original
answer. A successful send fails the refusal check. A duplicate verification invalidates the log.
The Open Chat variant uses a named loopback provider refusal for the explicit Settings check.
It requires the Chat dialog to open with an unobserved model and again after the failed check.
Each creation must have its own correlated readiness record and preserve the provider request count.
The case leaves the Workbench Start race and Voice suspension for separate tests.
The installed npm 1.7.0 night replay passed both macOS arm64 themes with the negative
controls under lab version
`1+28cd07cf0dcc2038e448c7fad855066243036e68f409d4241105a682be3691ed`.
LAB-0011 also passed both themes at that lab version with its seven-format attachment
round trip and missing-file control.

LAB-0012 creates two local document Pods through the installed UI. The test briefly adds a
checkbox to the unsubmitted form and requires the one-field check to reject it. It then verifies
the submitted name, the server's default policy and the saved record. It creates private PDF
and spreadsheet fixtures, connects them via the installed server and checks job status and
index health. Chat must recover both random references with the complete Pod, fetch and render the
exact PDF bytes and show a spreadsheet source location. The PDF module worker must arrive as
JavaScript. [The known worker media-type failure](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7889401794)
blocks this case on the audited build. With the spreadsheet withheld Chat must report
missing evidence without revealing the missing reference. This needs a working local embedding
deployment as well as a Chat deployment.

LAB-0404 and LAB-0137 also exercise the Send action control for J05. The first click is
intercepted on the live button. The same prompt and unchanged journey title must fail the
dispatch assertion. The next click must produce exactly one request and one saved prompt.
A separate read verifies the answer after reload. These checks cover one path through the
catalogue and leave LAB-0134 open for other goals.

LAB-0391, LAB-0404 and LAB-0137 passed with local inference on installed npm 1.7.0 in both
macOS arm64 themes. The night replay passed the negative controls for attachment limits, live
transport qualification and the Chat accessibility and diagnostic checks under lab version
`1+ab4a31ae703bf54e8c7e3d8b298de33c259cd7255520249ca0127fba37b266dc`.

LAB-0038 sends two grounded turns from separate disposable source files. It validates each
referenced manifest with the evidence store reader, then permanently deletes one Chat through
Chat History and restarts the server. The purged messages must stay gone, the other Chat must
remain readable and both original manifest files must remain byte-identical. An injected source
fact must fail the content check. Removing the purged Chat's manifest must fail preservation.

LAB-0201 copies an ordinary and a grounded answer through the installed Chromium clipboard.
The named loopback provider emits distinct marker groups and sees the grounded witness only
after the server reads the connected file. The copied text must retain the ordinary marker and
remove only the eligible grounded marker. The failed-copy arm denies both Chromium clipboard
permissions for the fixture origin and checks that a real write is refused. The named legacy
adapter also refuses its one fallback attempt. After permission is restored the lab verifies that
the previous clipboard value survived and a fresh copy succeeds. Both outcomes must emit the
expected counts and omit the answer text. Voice synthesis remains a separate check.
The installed npm 1.7.0 run passed both macOS themes and the negative controls under lab version
`1+46e10d654fe225b5029f6417db6d219d467831f9131e029a2d8bbab3eacd7840`.

LAB-0305 holds real Settings readiness requests against a named loopback provider. It checks
the expiry of an explicitly named timeout and the recorded deadlines of the two historical
defaults. For each default the active Chat completes an unrelated turn while the provider wait
remains open, then closing that browser tab must cancel the socket without replaying either Chat turn.

LAB-0408 uses Chromium to record a synthetic tone with a real MediaRecorder and follows the
installed speech-to-text path. It checks the exact 16 kHz mono WAV at the provider, preserves the
draft on provider failure or corrupt input, and checks correlated Activity Log rows. The
driver exports the local provider and normalization incidents and checks the installed Support
analyzer's projections. The native speaker, microphone, maximum recording size and Windows
require separate evidence.
The installed npm 1.7.0 artifact `bb83985460fc23254cbea833815361e10b0c7c9a0e55376a9e365a8d4387b70b`
passed all LAB-0408 arms and negative controls in both macOS arm64 themes with lab version
`1+9d20e5aec5b71a4b52056e591c5c393af45d62c0e53899f7299a6ec169c6405c`.
LAB-0409 passed both themes and controls on the same artifact with lab version
`1+ec17025cfe64e29dad8642983f6d6d5daf042071b9221dddb7344aa90f2ea4d5`. The installed Chat
switched between two fixture repositories with the same filename and rejected the unrelated
repository result. The companion native Workbench location check ran in LAB-0407.

LAB-0427 records a turn through the installed Voice dialogue with the LAB-0425 virtual microphone
and named loopback Chat and speech providers. It holds the original buffered Chat request before
the server receives it. A separately paired Settings session deactivates the selected model, then
the browser forwards the unchanged request. The case requires three correlated readiness refusals
for the same turn and model, zero Chat provider requests, a retained transcript and the visible
Retry and Discard controls. After model reactivation, Retry must deliver the original turn once.

A separate active-model recording must deliver once and fail the refusal verifier. The lab runs
this control even if the refused recording ends early. When a recording
fails, private diagnostics retain both outcomes, including whether the refused transcript was saved and whether Voice offered queued recovery.
The [installed qualification record](README.md#lab-0427-voice-queue-suspension) covers both
macOS arm64 themes.

The scheduled and manual **Installed gateway setup** workflow builds the checkout package and
runs LAB-0111 and LAB-0303 against that installation with a loopback gateway. It reports either
case failing through the qualification exit code. The receipt and private diagnostics stay in
runner scratch. Run the same selection locally after building the checkout and preparing the lab
as described in the [release lab guide](README.md).

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0111 --case LAB-0303 \
  --artifact "$PRIVATE/dev/artifact.json" --out "$PRIVATE/setup.json"
```

LAB-0111 starts with no gateway configuration. A named loopback provider records default Chat
and embedding probes, the refusal of an inactive model, explicit activation, and routing before
and after restart. Both Setup cases arm the browser observer before submission and require the
exact unverified-model warning to become visible. The Chat routing checks declare a context window
in the fixture catalogue and require that declaration in the installed server's model response.
LAB-0303 exercises actual socket resets and base-URL fallback, HTTP rejection,
wildcard filtering, and HTTP 503 followed by explicit recovery of the same model. Its local
HTTPS CONNECT fixture accepts only the synthetic gateway target. Setup with an untrusted
certificate must leave the installation unconfigured. Repeating with the fixture CA must carry
Setup and a subsequent Chat turn through the same proxy. The ephemeral TLS key stays in memory.
The case requires OpenSSL to create that identity. LAB-0111 passed both macOS themes and the
negative controls on installed npm 1.7.0 under lab version
`1+62336087c72f38ca8a742338e3fbda4f0c5d7d79ed85c698591dbfadaece1392`.

A separate LAB-0303 arm leaves the elected default's real completion request unanswered until
the installed server's 120-second discovery deadline. The provider must observe a closed socket
before the lab shuts down the installed server. Setup must save both models as unverified, dispatch
no probe to the peer and record the bound failure under the browser request's correlation. An early
or late closure and removal of the matching gateway failure each invalidate the receipt.

LAB-0303 also enters two named Chat deployments and an embedding deployment through the real
Setup dialog. The named loopback mock serves basic completions, strict JSON and tool calls.
Each named Chat must receive all three probes, and the active embedding must receive its own.
The saved capability and its correlated Activity Log record must agree. A model present only in
the discovery list must receive no inference and stay out of the saved profile. Removing a probe
or adding an inference request to the discovery-only model must fail the control.

LAB-0303 passed all arms and negative controls with installed npm 1.7.0 in both macOS themes.
Its receipt uses lab version `1+58982abd0a812088522ed296c115d9c3f159ffd55ca31cee7926714140c1e1af`.
Real DNS, a deployed external proxy and Windows remain open.

LAB-0432 passed the installed npm 1.7.0 logical synthesis ceiling in Light and Dark on
macOS arm64 with lab version
`1+49e4575d471e3d1fd5e1e5d1586f8d5eb8f14e5a484e43a736cd8503ed590268`.
The named loopback provider supplied the reported-window refusal and the marker-only repair.
The installed Chat showed its exact cited file for the repair arm. The exhausted arm spent
two logical attempts, made no repair call and kept the visible uncited warning. The second
arm also checked durable usage for the same turn. LAB-0060 covers transport retry with a real
local model and has a separate receipt.

LAB-0411 checks the localized context-overflow notice from a grounded Chat JSON response and
an ordinary Chat stream. The named loopback provider also returns two parameter-compatibility
refusals before completing a cited turn under the normal attempt policy. A separate arm returns
a smaller window, accepts the next request only if the actual wire budget fits and verifies that
the cited source survived. The driver reads the complete answer as the real browser
received it, from the request itself or from the page's turn stream.
All these arms and their negative controls passed against installed npm 1.7.0 in both macOS
arm64 themes with lab version
`1+ac0eab947fa78239e3079658b7d02b55abec0bf01e1f39b3d4e2eb9d6332b5e8`.
Terminal attempt refusal, its streamed notice and Windows still require installed qualification.

The current Pod creation and availability check targets the audited UI. The published 1.6.0
package still labels the rail item Local Knowledge. Prepare the checkout artifact from the
built revision, without mixing it with the published tarball. Before indexing, the unavailable
picker must omit the draft Pod and record six counts. The control alters each count and adds a
synthetic name to a copy of the real event. Each alteration must fail.

```sh
node "$lab/prepare-artifact.mjs" --from checkout --out "$PRIVATE/dev"
node "$lab/qualify.mjs" cases --case LAB-0012 --artifact "$PRIVATE/dev/artifact.json" \
  --profile "$LAB_PROFILE" --out "$PRIVATE/pods.json"
```

LAB-0009 warms each distinct operator-selected deployment immediately before its first Settings
activation. The real provider must return generated content on the bounded warmup. The Settings
activation still uses the original 30-second expectation. The lifecycle verdict separates
metadata discovery and independently witnessed embedding startup from actual Chat and tool
probes. The installed model replay passed Dark under lab version
`1+a84ce819f7aa65525a570690c99ff328c2db85c7176bfab507ec8129962d45a1`.
Light reached the saved and rendered marker and failed the exact answer check. The next receipt
preserved that check and the distinct correlations for the two restored model sends. The installed
npm 1.6.0 to 1.7.0 replay passed both macOS arm64 themes and the negative controls with real local
models under lab version `1+c5ec443d7bf639d707760edfb2bcfa812377a38665994da612993a8d05ff89c6`.
Changing a connection and Windows still require installed evidence.
