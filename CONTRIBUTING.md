# Contributing to Keiko

Keiko is open source under the [Apache License 2.0](LICENSE): anyone may use, study, fork and
redistribute it under that license. Its development is maintainer-led. A small team, the owner and
the maintainers the owner has appointed, plans, writes, reviews and integrates the code, so that
every change gets the full review described below.

## What we accept from outside the team

We are glad you use Keiko, and we want to save you effort that cannot lead anywhere. Please read
this before you invest time.

- **Bug reports are welcome.** Report a genuine defect through the
  [bug report form](https://github.com/oscharko-dev/Keiko/issues/new?template=user_finding.yml), or, without a GitHub account, through
  the [account-free form](docs/user-finding-report.md).
- **Other issues are closed.** Feature requests, epics, tasks and any issue that is not a genuine
  bug report are closed without further action. The epic and task forms are for the team's own
  planning. Questions about using Keiko belong in
  [Discussions](https://github.com/oscharko-dev/Keiko/discussions); a discussion carries no
  commitment to build anything.
- **Unsolicited pull requests are closed without merge.** Keiko does not take code from outside
  the team, so please do not build a feature or fix in the expectation that it will be merged.
- **Joining the team is by invitation.** The owner decides who becomes a contributor. Code
  contributions are accepted only from people the owner has approved beforehand, and only for the
  issues or areas named in that approval. Approved contributors work from an issue that the team
  opened or assigned on the delivery board and follow this guide and [AGENTS.md](AGENTS.md),
  including the independent review before every push ([AGENTS.md §11](AGENTS.md)).
- **Security reports stay private.** Never report a suspected vulnerability in a public issue,
  discussion or pull request; use the private channel in [SECURITY.md](SECURITY.md).

## How we work

Keiko is built to a production-ready, enterprise quality bar: strict TypeScript (no `any`), tested behavior,
minimal runtime dependencies, and reviewable, evidence-backed changes. The architecture and release constraints
are recorded in the [Architecture Decision Records](docs/adr/); read the current decisions before opening a pull request.
Working, clean, secure, verified code is authoritative. ADRs are architectural guardrails and
memory, not executable truth: if a repair exposes outdated, contradictory, or unsafe ADR text, fix
the code and update the affected ADR sections together. Do not preserve a defect merely because an
ADR recorded it, and do not create a new ADR merely to correct existing text.

No change is pushed before a reviewer who did not write it has checked it against the whole system,
not only the diff. Hard blockers are fixed before the push; every other finding goes, with a
severity, into the day's `Review follow-ups YYYY-MM-DD` issue, and each push gets a review note on
its pull request. Development sprints alternate with consolidation periods in which the team works
off those follow-ups. [AGENTS.md §11](AGENTS.md) is the authoritative text of these rules.

## Small, verifiable changes

Agree on the observable outcome and acceptance evidence before implementation. Keep each PR focused
on one independently reviewable result, or, for a release pull request that collects several
reviewed changes, each commit; split unrelated changes so a failed experiment can be reverted
without undoing unrelated work. Use the existing gates to verify the actual changed
behavior and report command, result, environment and limitations in the PR.

Rules that read free text (memory capture, redaction, intent parsing) carry seeded property tests
beside their examples, on the shared harness in `tests/support/property-testing.ts`; AGENTS.md §10
describes replay, scaling and the failure-first proof each property needs.

Consult [EXPERIENCE.md](EXPERIENCE.md) for relevant repository traps and maintain a lesson only
when evidence changes it. Review follows the existing
[review standards](docs/qa/review-standards.md) and
[settlement rules](docs/qa/review-settlement.md). Risk determines investigation depth, never
permission to skip required checks or the owner's integration authorization. Use deeper boundary
analysis for authorization, persistence, migrations, updater, supply-chain and workflow changes.

## Local development

Desktop window layouts belong to the current UI database, not merely its browser origin. The
desktop resolves the existing database installation identity before restoring windows; restarting
the same data store preserves its layout. Replacing a data store must not replay former chat or
repository references. Preserve unowned legacy browser snapshots, and never clear chat or file
content to repair layout restoration. See ADR-0027 for the storage and revision preconditions.

The local starter opens a connected browser automatically. If a session expires or the dev BFF
restarts, **Connect browser** opens a connected window directly, without a comparison code or a
second browser. The native handoff keeps private API authentication intact and returns no credentials
to the request. Running `npm run dev:start` again can reopen the running instance.

Knowledge Pods remain local, with no sharing roadmap or sharing placeholders (owner decision,
2026-11-04). The ordinary creation dialog asks only for a name and uses the existing server-side
`standard` policy default. Model routing stays in the central gateway configuration; local pod
storage does not imply local model providers. Keep existing policy, containment and audit guards.
See [Knowledge Pods](docs/local-knowledge/knowledge-pods.md) for the compatibility contract.

```bash
npm install                # install all workspaces from the single root lockfile
npm run provision:usearch  # ONCE per checkout — see AGENTS.md §2
npm run provision:ripgrep  # coding-runtime search tool; needed by customer-shape, the nightly real-binary journey, portable staging + npm runtime package build — AGENTS.md §2
npm run build              # compile TypeScript outputs
npm run typecheck          # strict type-checking for src + tests
npm run lint               # ESLint, zero-warning policy
npm run format:check       # Prettier check
npm test                   # run the unit test suite
npm run arch:check         # dependency-cruiser + import-policy + contract-boundaries
npm run arch:check:negative
```

See [AGENTS.md §3](AGENTS.md) for the full local gate loop and the touched-area gate table.

### Portable update trust

Portable updates must work without an Apple Developer subscription (ADR-0121 D7). On macOS,
native handoff copies from an admitted managed installation are checked against the exact current
artifact digests in the validated plan. Keep the managed-registration, release-signature,
candidate, containment and process-ownership checks intact. Optional Apple signature evidence must
remain truthful and cannot become a hidden prerequisite for an unsigned update.

### Standalone folder package

The standalone folder package (ADR-0121 D9) is the portable payload, every file unchanged, with
start and stop files around it. `scripts/build-standalone-package.mjs` repacks a verified portable archive;
the start files live in `scripts/standalone/`. A change here must keep three things true: the
payload is never modified, the folder form never performs or suggests an installation, and nothing
is downloaded at start. Both folder forms run Keiko inside their own program folder, which is never
a working folder: they declare `KEIKO_LAUNCH_FROM_PROGRAM_FOLDER=1`, so the server seeds no default
project from the launch directory (the payload's `app` folder, or the package folder itself in the
npm form) and the read surface refuses it as a root (`pathIsDenied` in `files-deny.ts`); a Chat
started without a folder is still kept there. `keiko.config.json` and `*.vault` are credential names
of the sensitive-path denial wherever they lie, so the standalone package's configuration beside its
start files is protected by name. Run `scripts/__tests__/build-standalone-package.test.mjs` and the
`portable-in-place` and `provisioned-config` suites of `keiko-cli`. The operator guide is
[`docs/release/standalone-folder-package.md`](docs/release/standalone-folder-package.md).

Every stable `latest` release carries the generic package of each desktop target. The assemble job of
`portable-assets.yml` builds them with `scripts/build-folder-release-assets.mjs`, and the publisher
uploads them in the same draft as the archives (`scripts/lib/folder-package-release.mjs`). Keep the
dot before the form in a package name (`keiko-<target>.standalone.zip`): shipped updaters read
every dot-free `keiko-*.zip` asset as an update archive, so a hyphenated name stops every update.
Run `scripts/__tests__/folder-package-release.test.mjs`, which checks the names against the
updater, and `scripts/__tests__/build-folder-release-assets.test.mjs`.

### npm folder package

The npm folder package (ADR-0121 D9) carries a portable archive's Node.js runtime and a pinned
lockfile; its first start installs Keiko into the folder with `npm ci --ignore-scripts` from the
registry the folder's `.npmrc` names. `scripts/build-standalone-npm-package.mjs` builds it; the start
logic and start files live in `scripts/standalone/npm/`. A change here must keep three things true:
nothing is written outside the folder and the state directory, no install script runs, and every
package npm downloads carries a public-registry sha512 integrity. The folder carries the release's
Node.js runtime without its headers, manuals and release notes (`include/`, `share/`, CHANGELOG.md,
README.md); every file it keeps is the archive's, byte for byte. Run
`scripts/__tests__/build-standalone-npm-package.test.mjs`,
`scripts/__tests__/standalone-npm-runtime.test.mjs` and
`scripts/__tests__/standalone-npm-install.test.mjs`, which runs the real npm against a loopback
registry inside an enclosing workspace. The package is no asset of the product release: after a
release, an owner in `KEIKO_RELEASE_OWNER_GITHUB_LOGINS` runs `.github/workflows/npm-folder-publish.yml`,
which starts each package on native hardware with
`scripts/testing/qualify-npm-folder-package.mjs` (`macos-15`, `macos-15-intel`, `windows-2025`) and
publishes the exact tested ZIPs through `scripts/publish-npm-folder-packages.mjs` as the attested
GitHub prerelease `npm-folder-<version>`. The prerelease is a transport, never latest, and grants no
update trust. A change to the builder, `scripts/standalone/**`, the script or the workflow runs the
same qualification on a pull request when the root version is already published on npm and its
product release `v<version>` exists; otherwise that run ends green with a notice. Run
`scripts/__tests__/qualify-npm-folder-package.test.mjs` and
`scripts/__tests__/publish-npm-folder-packages.test.mjs`. The operator guide is
[`docs/release/standalone-npm-package.md`](docs/release/standalone-npm-package.md).

### Activity Log runtime changes

What a person reads and what the model receives lose only the credential floor by default (owner
decision, 2026-11-04). `KEIKO_CONTENT_REDACTION=on` before startup lowers the threshold back to the
strict projection; `off` or an absent value preserves. The server resolves the setting once at startup
and records `chat.content-policy.resolved` (`policy`, `setting`; `warn` for an unrecognized value, which
keeps redaction). `deps.redactor`, the Chat model ports and the Chat connected-context workspace follow
it; the gateway, workspace and store never read the environment. Independently of the setting, the
Coding Workbench sidecar route always gives the OpenCode runtime the model's answer under the preserving
policy, because OpenCode is its own producer. `keiko_research_fetch` arguments leave for the public
internet and keep the full redaction. Evidence, audit records, memory proposals and Quality Intelligence
stay on `strictRedactor`; Coding repository search, Coding History exports and imports and support
exports keep their own redaction. Preserved content still loses configured infrastructure-secret
literals, private keys, URL credentials, `Authorization` header values, encoded-looking Bearer/Basic
values, JWT-shaped bearer tokens and known token shapes.

The Activity Log is the only thing that ever leaves the machine and carries no personal data: its sink
refuses a value with a space, a name, IBAN, telephone, card or account number, a date with a year, an
IPv4 address, a remote URL or host and personal field names, whatever field carries them. Never loosen it to keep a value
readable; emit a count, a closed value or a digest. The setting applies to every configured provider; it does not infer
trust from a provider hostname. `chat.request.dispatch` records the per-call `contentRedactionEnabled`
without source text. See [the operator procedure](docs/troubleshooting/chat-content-redaction.md).

Source redaction uses the shared security owner to preserve language syntax while masking credential
values under the default content policy, including escaped JSON/JSONC and YAML scalars. An unsafe or
ambiguous projection, or an existing source-size limit, produces a body-free refusal; connected retrieval treats that source as
unavailable. EOF-only JSON prefixes and public, unquoted Java fragments retain their safe text
projection under the documented guards (ADR-0022). Gateway
and BFF streaming retain incomplete source/credential context and discard pending text on cancellation.
The existing Activity Log records projection revision, region/refusal counts and pending-buffer
counts; it never records source, credentials or parser diagnostics containing source text.

Chat draft recovery reuses the private UiStore and authenticated chat-bound revision checks.
The `chat.draft.operation` Activity Log records lifecycle and status without draft text;
concurrent stale writes must preserve the local draft and require explicit conflict resolution.
The Coding Workbench composer reuses the same store and revision checks per Workbench window
(`surface: "coding-workbench"`); never add a second draft store for another composer.

An unchanged privacy-elided Files connection may reuse its conversation-bound canonical
acknowledgement only when the persisted fingerprint and visible scope both match. Restore the
existing local edge without starting another source intent or cancelling its response. Missing or
changed ownership and genuine navigation retain the normal guards; unrelated source holds remain
intact. The existing `automatic-suppressed` Files scope decision joins the original acknowledgement.

Production runtime behavior extends the existing Activity Log; it never creates a second logger,
event store, analyzer, or incident subsystem. Register every operation through the canonical typed
APIs in `keiko-contracts` and emit only the registration-derived event shape. The checked-in
`docs/observability/op-catalog.generated.json` is generated from those canonical declarations and
emitters. Its typed registry is authoritative; the legacy literal scan is migration input only.
Adapters rebind events with `withActivityLogCorrelation` or `withActivityLogParentCorrelation`,
preserving producer-owned ids and the non-enumerable registration/rejection markers. Test the
forwarded event through the real registered formatter: a buffer alone cannot detect a marker
lost by an object spread.

Each registration owns exact fields, bounds, data classes and vocabularies, causal and lifecycle
semantics, analyzer projection, failure classes, proof ids, and release impact. Unknown or dynamic
operations, arbitrary metadata, nested objects, missing required fields, unbounded strings, and
unknown error/loss states fail closed. Persisted v2 records also require the sink-owned version and
digest dimensions, compatibility/writer state, and complete `(pid, instanceId, seq)` identity.
STT dispatch evidence includes the sent container class and audio byte count; completion evidence
includes the provider HTTP status only when a response was received. Browser dictation converts
completed recordings to PCM16 WAV locally and reports normalization failures through the existing
client diagnostic sink, without retaining audio or provider error bodies (ADR-0100 D8).
Tests for changed behavior assert the emitted line and the support-analyzer projection. Regenerate
the catalog with `npm run generate:op-catalog`, then run `npm run check:activity-log`, the Activity
Log implementation gate, which required CI runs unchanged. Every run builds the packages and
evaluates the complete registered inventory by composing `check:op-catalog`,
`test:activity-log-scenarios` (the curated end-to-end scenario matrix), `check:error-observability`,
`arch:check`, `arch:check:negative`, and `check:release-impact`; it takes no changed-file input, so
a narrower change set never narrows what it proves.

Expected Memory capability states and salience extraction/capture summaries use the registered
`server.diagnostic.observation` timeline at info, without an error kind or automatic failure incident
(#4247). Producers explicitly declare `diagnosticOutcome: "routine"`; unclassified diagnostics and
real model, vault or vector-index failures retain the failure channel. Shutdown start is info even
with work in flight; faulted cleanup retains its warning and failure evidence.

`client.citation.activated` records a citation click and its source selection under the
activation correlation. `reason` describes the source fingerprint: `matched` (one root),
`unmatched`, `absent`, `malformed`, or `ambiguous` (several matches). `outcome` records
`opened`, `open-refused`, `picker-opened`, `picker-dismissed`, or `refused`; an opened picker
is not a successfully opened file. `rootCount` and `matchCount` explain the choice without
recording the fingerprint, file path, source label or citation text. The registered server
projection retains these closed fields on the existing Activity Log timeline.

`client.coding-run.restored` records, once per distinct restoration, how the Workbench rebuilt a
settled coding run's conversation from Coding History after a reload, under the run's own id (the
correlation its `coding-runtime.history` lines carry). The timeline carries the newest messages the
safe-activity contract's bounds admit (`timelineCount`, `turnCount`, `feedBytes`); every older
message the feed cannot carry stays in the transcript, whole (`transcriptCount`,
`transcriptChars`), so no message of the run is shown in neither place. The restoration reads the
run's messages from the newest end and only as far as the feed can still hold them; everything
older is named for the transcript by position and never examined. `cutCount` counts timeline
messages cut to the per-message bound and `historyTruncated` says Coding History itself cut the
task's messages: only those two leave text shown nowhere, so only they make the page say "Activity
truncated.". Counts only — never a message, path or run name.

`client.coding-workbench.interaction` records, at info and on the routine budget, what the human
did on the Coding Workbench page (#3897): a disclosure opened or closed (`section`, `expanded`), the
progress state (`progressState`), the agent picked (`build`, `plan` or `custom`, never a custom
agent's name), a start the human gave up before it had a run (`start-cancelled`), a jump to a pending decision, a repository bound for trust (its two body-free ids)
and a changeset received for review (`fileCount`). Once per mounted window, `repository-resolved`
records where its repository came from (`repositorySource`: `window`, `shell` or `none`; never the
path; #4068). These were warn/unknown `client.diagnostic`
notes before and buried the rare real browser failures. `gateway.setup.target.accepted` records,
at info, that Gateway Setup accepted a loopback target (KEIKO-0884), with the request correlation
and the closed `targetClass`; it is no longer an error-level `server.diagnostic.failure`.

`client.coding-workbench.request-timed-out` records, at warn on the failure budget, a runtime
request the Coding Workbench gave up on at its own client-side deadline (#4109): the closed `call`
(`status`, `snapshot`, `start`, `approval`, `stop`, `takeover`, `retry`, `recovery-ack`, `pause`,
`resume`, `follow-up`, `revert`, `inbox`, `research-revoke`, `question-answer`,
`question-reject`) and `deadlineMs`, under the failed request's correlation id; a mutation that
Stop preempted is not a timeout and is not reported. The deadlines come from measurements: 10 s for
status and snapshot reads, 15 s for Stop, 180 s for start (a cold start is unmeasured) and 60 s for
every other, unmeasured, mutation. A start that hit its deadline re-reads the run, because the
server may have started it; when the client hung up before a run existed, the server creates none
and records `coding-runtime.operation.refused` with the route-level reason `start-abandoned`, a
reason never stored or sent as a failure code. Stop is never queued behind another mutation: it ends the client
wait of the one in flight (no alert, no failure) and drops those still waiting, and stays enabled
while another mutation is pending. Closed values and one duration only.

`gateway.conversation.admission` records the closed decision before a conversation model call,
with admitted and current configuration generations and the request correlation. A successful startup
observation remains usable for the same configuration generation; its age is diagnostic only
(`allowed-fresh` or `allowed-cached`). Conversation requests, page loads, model-list reads and
Workbench choices never initiate another readiness probe. Configuration replacement invalidates the
observation; a failed or missing result requires explicit verification in Settings > Models.
A definitive authentication or missing-model failure on a real model call withdraws that exact
current observation (`provider-rejected`); a late failure cannot overwrite a replacement generation
or a newer verification. Rate limits, timeouts and transient provider errors do not erase a proved
capability. Refusals distinguish model or generation replacement, absent observations, failed probes
and invalid timestamps without recording model names, requests or answers. An uninvoked model port
consumes no physical synthesis attempt or uncertain output reservation; actual interrupted provider
calls retain conservative accounting.

Keiko lists every model a gateway offers through metadata requests, which cost nothing, and sends
an inference request only to a model a person activated (#4351, owner decision 2026-11-13; manual
activation, product decision 2026-11-16): a check loads the model, which on a shared gateway evicts
a model somebody else is using. Startup checks no chat model and starts no tool-calling proof; every
chat model is inactive until the person activates it in Settings > Models (per model or "Activate all"),
and that activation is its readiness check; it is then remembered across restarts and updates until a
new installation, a changed connection, Deactivate or a proven failure discards it (owner decisions
2026-11-28 and 2026-12-18). Saving the configuration again deactivates only the models whose connection or credential
changed or that were removed, and the person can deactivate an activated model there again (Deactivate,
`POST /api/gateway/readiness/deactivation`): that sends nothing to the provider, the model leaves the
Chat picker and is refused until it is activated anew, and a deactivation while that model's check
still runs is refused (`gateway.readiness.deactivation` records the closed outcome). Only activated models are offered by the Chat picker and elected as an automatic
default (Chat create and the Workbench prefer activated models over a better-ranked inactive one);
a pick or a Send in Chat and a pick or Start in the Coding Workbench never start a basic-chat check.
The Workbench proves tool calling and context only for an activated model. Startup still probes the
embedding model in use, and Gateway Setup verifies the model that becomes the default (which
activates it) and the embedding model in use: the other listed models are configured as listed and
inactive. Gateway Setup keeps the full verification round for explicitly named deployments;
for a discovered listing, a candidate the walk reaches and the gateway rejects is dropped, a wildcard
route pattern is dropped by its shape without a request (a listing of nothing else fails with its own
reason), a default that got no verdict from a gateway that answers (a timeout of its completion, a rate
limit, an overloaded status) is kept unverified and the walk stops, a failure to reach the gateway at
all (refused connection, unknown host, TLS or proxy fault) is no verdict and takes the existing
base-URL fallback and deferred admission without saving anything, and the listed models no request
reached are configured and reported as unverified. A model kept without a verdict is saved only
because the answer names it as not verified (the dialog tells the person to activate it in
Settings > Models), its tool-calling record is `unverified`, and no successful observation is
recorded for it. A request for a model with no current positive observation is refused and starts
no check: Chat send and regeneration answer 400 `CONVERSATION_MODEL_NOT_READY`, a coding run start
is refused as model-unavailable (`conversation-not-ready`), and the Voice queue retries a bounded
number of times and then suspends with the transcript kept. Opening an empty local Chat requires a
configured chat model and works while readiness is unknown or failed; `chat.creation.opened`
records the closed readiness observation without starting a check. A window opening or restored
selection reads the Workbench profile with `check=use`, which may join a check that already runs and
report the state but never dispatches one; a pick or Start sends `check=1`, and a Start belongs to the
model it was pressed for (a model adopted or picked meanwhile ends its wait with a plain message and
starts no run). `gateway.readiness.scope` records how many models were listed and checked and why,
only for a check that actually sent a request; `gateway.readiness.selection` remains the record of
the server's selection route, which the Chat picker no longer calls; and
`gateway.readiness.automatic.started` carries the closed `checkReason` (`startup`, `fallback`,
`selection`). Nothing renews or recovers a model on a timer or passive read. Activation may retry an
unsuccessful check. Startup-owned catalog work can be observed with a bounded, cancellable metadata
wait; disconnecting a browser does not cancel shared discovery or start another provider call. The
Workbench profile describes the model chosen in its picker (`modelId`) and its own observed
verification, rather than the gateway-wide state. `model-verification-pending` means that a check of
that model is already running; a tracked model nobody activated is `conversation-not-ready`;
`tool-calling-unverified` records an unknown tool capability without dispatching a probe.
See [ADR-0171](docs/adr/ADR-0171-gateway-readiness-capability-reconciliation.md).

The tool-calling check runs in two steps (#4351, owner decision 2026-11-13): first as production works, the
tool offered and no forced `tool_choice`; only a model that called no tool is asked once more with the
forced named call. It ends in one of six closed outcomes (`called-unforced`, `called-only-forced`,
`forced-refused`, `no-call`, `tools-refused`, `inconclusive`), recorded as `toolCallingOutcome` on the
existing readiness completion lines and told in plain words in the tool-calling evidence of
Settings > Models. A forced call the provider refuses (a thinking mode answers HTTP 400 to
`tool_choice`) is never a verdict that the model cannot call tools, and writes no "unsupported"
record, but it confirms nothing either: the conversation stays admitted and tool turns stay
`unverified` until a check passes. `called-only-forced` is admitted. Settings > Models words every closed outcome in one plain
sentence per language (`settings.models.toolOutcome.<outcome>`, informal German), saying what it was
and what to do next, in place of the server's English evidence; a new outcome without a sentence
fails a test. A check a
person starts in Settings waits at least the interactive silence floor for a slow model when the stored
configuration does not name a provider timeout (a timeout a person named, whatever its value, stays as
configured; a person's value is stored with `timeoutNamed: true`, and Setup's own 30 s default is
stored bare, as are the 30 s and 120 s defaults of installations written before the marker, so those
read as defaults); it is bounded, cancelled when
the request closes, shown on the start line as `chatProbeTimeoutMs` and announced as still running; no
conversation turn is affected. Every tool definition leaves the gateway as a plain object schema (no
`oneOf`, `anyOf`, `allOf`, `enum`, `const` or `not` at the top level; the alternatives are named in the
description), and Keiko's own validation keeps using the original schema; a hermetic walk over every
registered tool definition fails on any other construct at the root; alternatives nested below the root
pass unchanged (the captured provider 400 and rule name the top level; a live pass is the evidence for
nested ones). A meter read that withholds the window probe for an unused model records
`gateway.context-window.probe` state `skipped-unused` once per deployment and generation. The meter read of a Chat's context window
sends its probe only for a model a person has used: an actual model call completed through the
current configuration generation, or an explicit Settings check passed (a startup observation is not
use). Operator procedure:
[`docs/troubleshooting/model-does-not-call-tools.md`](docs/troubleshooting/model-does-not-call-tools.md).

`chat.scope.update` records a serialized source update as `applied` or `conflict` under the
request correlation, with optional `expectedScopeDigest`, required `actualScopeDigest` and
`resultScopeDigest`, and connected/local-knowledge/Git-change source counts. Send and PATCH
validate a supplied `expectedGroundingScopeIdentity` against the current server-issued identity;
a stale identity returns 409 `GROUNDING_SCOPE_CHANGED`. Git-change description authority is
checked separately, and ordinary regeneration refuses connected folder, knowledge and Git-change
scopes with 409 `NOT_APPLIABLE`. See ADR-0057 for the identity and admission boundaries.

Connected-folder retrieval joins `search.connected-context.source-details`, `selection-details`,
`completion-details`, and `answer-details` with the completed operation under the same request
correlation, process, and source/query digests. These typed siblings retain the existing contextual
field cap. Source details describe actual path/reference admission and eligibility. Extensionless
document admission uses one shared case-insensitive `README`/`CONTRIBUTING` shorthand allowlist
independently of overview ranking. Ordinary prose cannot become an explicit file merely through its ranking bucket;
explicit filenames and every existing scope/read grant remain authoritative. Selection
details describe calibrated floors, high/low confidence, addressed-file demotion, reranker
disposition, continuity counts, and worktree/semantic freshness observations. Assembled reads and
final sent evidence are distinct: `answer-details.filesInPrompt` describes what reached synthesis.
The correlated `search.connected-context.evidence-details` sibling carries certified descriptor
counts within the same unchanged contextual-field cap. Existing source-detail rows retain all
their fields. Only counts, closed dispositions and digests enter the log, never paths, declarations
or answers. A question that names a subfolder (`commands-Ordner`, `components/PromptInput`) reads
that subtree as bounded whole-file listing evidence within the known-fit capacity, plus at most
eight of its documents; the same sibling records `namedDirectoryFocusState` and its counts (#4429,
ADR-0022).
The six-reference intake preserves the primary local trace frame and explicitly named question
paths before secondary frames or conversation referents. Prompt fitting preserves a complete
matching line when it fits the remaining UTF-8 byte grant, rebinding source ranges and stable
identities before citation reconciliation. Physical reads remain actual I/O counts: import
classification and parsing share one complete guarded source read rather than charging another
classification read. Existing final-prompt, range and read observations describe these decisions
without recording source text or paths.
Grounded single-source, multi-source and hybrid prompts place the existing redacted answer
task after supplied evidence and uncertainty. The same ordering applies to single-source and
multi-source marker repair; hybrid repair already appends its task. Governed memory and
continuity remain untrusted context inside that unchanged task block. Existing final-prompt
selection and gateway admission record fitted counts and costs; citation validation and
original input/output grants remain authoritative.
Marker repair requests bounded insertion annotations anchored by unique original prose, so
models need not copy generated code. The existing owner constructs the candidate and reuses
all unchanged marker-only, code/assessment, fitted-evidence and cumulative-budget validation.
Literal marker-only responses remain compatible under the same checks.
Symbol discovery groups the existing bounded excerpt reads by source within each observation
wave. Current source snapshots, definition/call/parent certificates and original per-window grants
remain binding; this introduces no persistent source cache or additional synthesis attempt.
Endpoint definition traversal binds a registration's observed handler reference to its current
lexical AST target. Further calls retain their exact callable owner and complete observed spans;
same-named declarations and uninvoked nested functions do not certify that relationship.
Contextual natural-language code questions can seed the same bounded definition traversal from
current AST callable owners of actual lexical source hits without requiring an HTTP route or a
user-supplied identifier. Lexical overlap does not certify invocation or an unrelated declaration;
continuation retains the existing exact ownership, currentness and read-budget guards. The existing
selection-details Activity Log records the admitted contextual definition seed count only.
Productive string literals can identify a callable; comment-only matches cannot. Contextual roots
reuse their observed exact declarations and original-query relevance instead of repeating a global
symbol-name search. Only sources with indexed outgoing relationships require contextual excerpt
reads. Unavailable source reads retain explicit uncertainty; cancellation and scope denials propagate.
Contextual traversal shares the plan's structural request context and exact limit binding. Fully
verified definition lookups retain the existing decision to skip redundant optional traversal.
Imported targets retain exact runtime module-export identities. Explicit compiler output mappings
reuse already guarded metadata and can address only admitted sources in the owning package.
Structural AST, import, symbol, endpoint and source/test intake honor the actual caller file
ceiling. A null ceiling uses the finite admitted candidate inventory, including resolver metadata
reservation and request-local current-source metadata capacity. The code intelligence build also
bounds the source text it parses (32 MiB) and reports the bound as a candidate limit, counted on
`evidence-details`, instead of exhausting the heap (#4456). Finite enrichment grants and
bounded complete-text reuse retain their separate limits.
Unreadable or partially observed re-export branches retain uncertainty; missing indexed exports
cannot certify a unique runtime target when a competing branch is unobserved.
A guarded current definition reached through an observed inline-callable reference retains its
definition evidence and a resolved reference edge. Declaration priority does not certify callback
invocation; continuation retains that reference relationship and `source-graph-incomplete`.
Partially overlapping excerpt windows retain uncovered lines and their originating strength;
deduplication removes only lines already covered by a higher-priority window.
Exact structural endpoint-registration ranges and their existing surrounding-context boundaries
split broader ordinary windows. Uncovered surrounding evidence retains its relevance and priority;
these spans do not certify handler invocation.
Natural-language matching separates standalone citation-format clauses from the search subject.
The conservative citation vocabulary leaves quoted text and unrecognized identifiers, paths and
routes intact. Definition intent and content groups use that same subject while the original query
and diagnostic identity remain unchanged. Persistent natural-language match identities carry a
normalization revision. The existing completion-details Activity Log records only the aggregate
removed-clause count across actual searches; literal, regex and exact-symbol matching retain their existing semantics.
Numbered, letter-led compounds retain their full spelling as contextual lexical hints before
camel-case fragments are extracted. Their shape alone never grants exact-target or code-symbol
authority: a complete spelling receives literal lexical relevance only at a lexical boundary.
Unicode letters, combining marks, numbers, underscores and hyphens continue the same compound;
punctuation and filename separators can delimit it. Matching and excerpt confidence use the same
case-sensitive or case-insensitive rule. An absent complete spelling preserves full-question
matching, including technical aliases and ordinary context.
The existing persistent natural-language matching revision invalidates older scores. After actual
excerpt assembly and final prompt fitting, an unobserved compound hint lowers selection confidence
without removing evidence or claiming a keep-one fallback; fresh and cached packs share this rule.
Contextual natural-language keep-one fallback retains the first lexical producer's order only for
the same live content identities, without semantic evidence or successful reranking. It remains
low confidence and changes no floor, exclusion or grant. A path admitted only from the previous
answer never counts as that fallback's own evidence, so it cannot displace it (#4458). Ordinary document excerpts include the
complete current redacted source when it fits the existing window and total budgets; explicit
selections, certified ranges and source-code excerpts keep their requested geometry (ADR-0022).
Returned and persisted answers use the confidence of their actual sent source; another source cannot
supply its missing spelling. Existing completion events record the target decision/count, selection
confidence and actual read counts. The existing `chat.context.selected` event records available
fitted selection confidence without source bodies.
Evidence manifest hashes and ranges enumerate final sent excerpts; retrieval candidate counts, usage and omissions
retain the actual earlier work. Existing prompt sent/available counts distinguish fitting removals
without inventing retrieval omissions.
Zero-length deduplicated metadata aliases remain in retained packs but add no empty prompt evidence
fences. Positive bodies, whitespace source lines, document labels and citation authority remain
unchanged; existing final-prompt counts and costs describe the serialization.
Lexical relevance establishes neither an answer fact nor precedence between conflicting sources.
An observed admitted callable may retain an imported constant declaration only when its current
TypeScript lexical binding, nearest callable owner, declaration identity and physical identifier
span agree. Calls retain their existing priority; value references use the remaining bounded
frontier, carry reference uncertainty and an exact source witness, and never certify invocation or
a call cycle. Shadowed, uninvoked, dynamic, ambiguous or stale references remain unsupported;
missing owner metadata reports source-graph-incomplete. Retaining a declaration does not evaluate
a computed runtime value.
An explicit natural-language request for recursion can retain observed static call cycles as
coherent source evidence. The request-local trace records exact nearest-owned call edges before
repeated targets are suppressed, derives finite strongly connected groups from selected declaration
identities, and leaves the acyclic parent tree and reference uncertainty unchanged. References alone
never certify a call cycle. Every member must remain selected and current at allocation time.
The existing allocation runs first and remains unchanged when it already retains all requested
cycles. If a cycle is missing, one alternative starts from the same bounded initial allocations,
admits each complete cycle atomically through the existing whole-target and parent-caller guards,
then continues the existing shared order. It is used only if it retains every cycle already complete
in the original allocation and adds at least one missing complete cycle; otherwise the original
allocation remains. This adds no source reads, relevance bonus, reserved bytes, file quota or budget
increase. Ordinary evidence retains its existing separate share. The existing selection-details
Activity Log records only requested and planned static-call-cycle counts; those counts do not claim
that a call executed or that a final answer covered the cycle.
Physical excerpt allocation funds selected, current target definition windows and their observed
parent caller spans inside the existing connected share and each physical excerpt's byte limit. A
compact caller span remains bound to its original current parent, exact child and observed source
coordinates; it does not acquire a new definition certificate. Independent roots and files within
each root receive bounded initial byte portions. Existing certified traversal sets file order;
existing query relevance orders targets within each file, with stable ties. Roots and their file
queues take turns within those portions. After that bounded pass, shared opportunities combine
the existing root-local relevance nominations with the existing root/file turns. Each relevance
nomination considers its file's higher-scored and tied whole targets in stable certified traversal
order. Existing admission checks retain the longest prospective prefix that fits jointly with
the nominated file turn. If no joint proposal fits, the feasible relevance proposal is retained.
This bounded tradeoff applies to new targets; previously funded targets remain intact. Whole
targets that fail admission remain separately retryable, including later targets in served files.
A shared file turn advances only after a newly funded whole relevance prefix makes progress.
Pending file nominations first consider existing queue heads below the current relevance
nomination's score. Nominations from files with higher or tied heads remain fallback candidates
when no target from the first group fits jointly.
Each group uses its existing relevance-ordered queue head's score, highest first. At equal head
scores, an unfunded physical file precedes continuation in a file whose head is already fully
funded in committed state. Among unfunded files, a selected definition that reaches its actual
physical head score and owns a certified selected child precedes terminal-only nominees. This
uses the existing owned-continuation eligibility check; a weaker descendant cannot become an
independent head-level source seed. Remaining ties retain their existing stable order. The first jointly feasible target in a different
physical file whose queue head is not fully funded receives the shared file turn.
When the relevance file's head was already fully funded in committed state before the turn,
its pending whole targets at or above the first nominated file's queue-head score also
participate in the joint proposal. While the extra opportunity remains eligible, each guarded
relevance-file and first-file checkpoint probes the existing owned opportunity, then same-file
targets tied to that actual head score within the ranked entry's certified owned-call family.
The family includes its selected owned children and its selected parent's owned children only
when the ranked entry is itself a certified owned child of that parent. Existing stable order
and whole-target guards apply. Only an actually selected guarded owned continuation establishes
owned progress. A global competing return retains its guarded state and any prior owned-progress
fact; it does not establish that fact merely by returning a different state. Mere file equality
also does not establish family membership.
Actual owned progress or a newly guarded tied family target in these eligibility probes closes
the extra second-file opportunity for the entire outer shared turn and clears any earlier
uncommitted second-file checkpoint. Later callbacks cannot reopen it. These eligibility probes may remain unpublished;
a refused tie is not guaranteed funding. Zero-score ties participate under the same rule.
While eligible, the existing fair order may guard a second body in a physical file distinct
from both, whose nominee meets the same first-file head score. Its head must not be fully funded
in the joint proposal, except for a committed parent with a pending owned continuation as
described below. Every retained joint preserves committed whole targets, the guarded
relevance proposal at that checkpoint and the first nominated body. The relevance-only proposal
grows separately; explicit successful second-file results retain the latest such joint through
both prefix loops, so a later first-file-only result cannot replace it while eligibility holds.
The second nominee may change under existing order. This bounded physical-file turn takes
precedence over later uncommitted higher-scored prefix additions in the already-served file
when they cannot fit together; when they fit, the latest guarded joint includes them.
A disqualified turn instead maximizes the original guarded single-fair prefix, then applies
one final owned opportunity. A prior owned result is reused only for the identical raw joint;
classification does not publish its probed tied targets. If no second joint is retained, the
feasible first-file joint remains the fallback. Funding the relevance head only inside a
provisional proposal does not enable this extension. Scores, ownership, currentness, authority,
byte caps and deferred retries remain unchanged.
A shared joint proposal may also fund one finite chain of selected definitions connected by
certified nearest-owned source calls. The exact parent/child witness carries this ownership;
a reference edge alone does not qualify. The first new child must itself own a selected child.
It must meet the nominated physical file-head score unless a fully funded owned connector on
that same lineage has already met that comparison and owns a selected child. A starting parent
can discharge the comparison when it is fully funded in the continuation's actual input state,
meets that comparison and owns a selected child. That input may be committed state or an
already guarded joint proposal; other branches retain their own floors.
This gives a multi-body source continuation one bounded opportunity while standalone terminal
leaves keep their existing ranked and deferred turns. Already funded connectors can be
traversed without counting as progress; after the first new target, lower-relevance descendants
and terminal leaves may complete that chain.
A newly guarded first-file definition that owns selected children retains its finite source
continuation at that physical file's own head score. An already FULL first-file parent resumes
at the same own-head comparison. This source turn retains its guarded joint through both
ranked-prefix loops, growing compatible whole targets from that same state. It does not add
terminal fair-file loans or reopen global competing nomination. Failed descendants retain the
feasible source joint; their complete bodies still require the existing admission guards.
Outside a retained source turn, a continuation below the nominated head yields when an unfunded
selected body at or above that head still fits the existing whole-target guards from the same
pre-child state. The canonical nominee follows the already-computed shared target order:
relevance and stable ties within each source root, interleaved between roots. Its complete body
must pass the existing guards first. Pending same-file targets at or above the nominee's score
may then join in stable file order through the same guards. While retaining this guarded
canonical proposal, the existing pending fair-file order may admit a distinct physical file
whose head is not FULL in the proposal or resume its committed FULL parent. This joint addition
first uses the canonical nominee's score, then the borrowed floor if no such addition fits; it retains the canonical body
and its guarded same-file prefix. If no joint addition fits and the canonical physical file head
is already FULL in committed state, the existing pending fair-file order may instead nominate
an alternative from the original pre-child state. That alternative must meet the borrowed floor
and pass the same whole-target guards. Each selected nominee's pending same-file targets at or
above its own score may join through the same guards. A failed extension retains the previously
feasible proposal, and the guarded canonical proposal remains the fallback. Failed proposals
are neither reserved nor read. Deferred final retries retain their existing admission rules.
In global competing nomination, an offered FULL parent can resume its pending owned continuation.
It must have been FULL in committed state, lie outside the canonical file, and meet the existing
nomination score floor. Its finite certified owned continuation uses its actual physical
file-head score and adds at least one newly guarded whole target before it can be retained.
This resumed branch preserves the input joint and does not reopen global competing nomination;
the existing fair-file order and fresh-target admission remain unchanged.
Existing source order selects one branch, and
identity tracking bounds recursive cycles. Every target still passes the existing currentness,
whole-definition, physical-window and connected-share checks; a failed extension retains the
original feasible joint proposal.
A file whose relevance-ordered head is fully funded is eligible for another file turn only
through an already fully funded parent with a pending owned multi-body continuation.
Availability uses the lowest score among pending unfunded physical file heads and the current
relevance file head to find possible nominations. Actual admission uses the current
nomination's physical file-head score. A feasible external joint
proposal may also extend individually fully funded parents in the relevance file at that
external file's actual head score. Those parents must have been fully funded in committed
state before the turn; funding them only inside the proposal does not enable this extension.
The admitted proposal retains the external file body and the original joint fallback. Other
pending targets in a funded file do not acquire a new file turn. Assigned, statement, returned
and awaited calls qualify equally; return and await remain relevance hints, and source
ownership does not certify handler invocation.
Infeasible nominations remain eligible without blocking feasible nominations in other files.
A weaker target or compact caller window does not complete that head's file opportunity.
Higher and tied file heads retain their existing relevance turns and guarded deferred retries.
A nomination that adds no prefix target cannot donate fresh fair-only bytes; deferred file turns
remain eligible for a final guarded retry in their existing order.
Aggregate same-file unions consume the connected share; each physical excerpt retains its existing
per-window limit. Shared physical lines and separators are charged once;
upgrades retain already funded targets, later same-file targets remain eligible, and an oversized
branch spends no partial reservation. Explicit human selections remain first, and ordinary ranked
evidence retains its share of the existing grant. Reserved windows precede ordinary extras.
When current coverage windows apply, independent search windows and unfunded discovered-definition
windows share the residual byte grant through bounded queues after explicit human and funded
current windows. Unused portions return to their shared grant.
Bounded initial opportunities protect portions for every already selected, file-capped readable
path, including definition-only evidence, before expansion consumes the remainder. Paths without a
retained nonempty initial view retry shared bytes before already served paths expand, preserving the
existing order within each group. When no current coverage windows apply, manual selections come
first, followed by existing definition context windows overlapping an original ordinary atom range,
the independent ordinary remainder and the existing fallback. These opportunities do not certify
declaration ownership or invocation.

Natural-language ordinary reads reuse the canonical query term groups on the current guarded,
redacted source. Only already proposed ranges can receive separate bounded opportunities for
those groups; repeated stronger matches cannot consume every opportunity before another requested
aspect is considered. Existing order within each group, full-range admission, deduplication,
source currentness and every byte, file and deadline grant still apply. Explicit selected line windows,
funded definition windows and trace priorities retain their existing behavior. File-pattern, regular-expression
and exact-symbol queries do not use this scheduling. A matched term group is lexical
coverage, not proof of a complete implementation or a supported answer.
The existing completion-details event records served canonical query-group counts
for these ordinary reads. Counts are summed per path and describe actual reader coverage before
final prompt fitting; no source or query text enters the Activity Log.

Already admitted named source files are prioritized before the shared code index applies its
existing source-file ceiling; resolver metadata remains reserved within that same ceiling. The
request fixes that preference before its first index build and reuses the same canonical index.
For contextual whole-file questions, fresh callable evidence is observed through the existing
batched reader within the existing aggregate discovery-byte capacity. The reader derives window
capacity from finite requested ranges and remaining bytes, with the existing deadline and cancellation
guards. Current callable ownership and actual code matches precede root selection; contextual roots
use the existing query and certified-definition capacity. Explicit selected lines, non-addressed
discovery and route tracing keep their own rules.
Lexical query-group coverage alone never certifies the requested implementation or an answer.

The governed request's existing document collector checks the original remaining file and
excerpt-byte grant before each extraction. It bounds the redacted logical projection, including
UTF-8 separator bytes, within that capacity and discloses exhausted or truncated evidence. All positive returned document
projections reserve their bytes and distinct paths before code reads. Final usage preserves any
larger assembler usage and retains original initial usage plus actual consumed code bytes and
distinct positive-consumption paths plus all actually returned positive document projection bytes
and paths, even when later invalidation or assembly drops their published views. The reservation
does not enter assembler initial usage, so those contributions are not charged twice. Raw document
input, parser work and all filesystem I/O are outside these excerpt charges.
Each batch uses one classified, redacted source snapshot. A later expansion uses a fresh guarded
read and must match the first
complete redacted-source fingerprint; a mismatch invalidates all views for that path without
refunding consumed bytes. Subsequent passes exclude processed ranges and retain actual partial-view
identities rather than claiming complete bodies from clipped reads.
The existing selection-details operation records planned ordinary ranges on attempted reader paths,
ordinary ranges intersected by nonempty returned views, and deferred definition ranges. An
intersection count does not certify complete source content; truncation and omission counts remain
authoritative.
Separately identified returned partial views retain their actual ranges, contents and physical-view
identities through assembly, without inventing continuity or uncharged separators. Unidentified
multiple uncovered views remain fail-closed; conflicting views retain uncertainty. Bounded
observations do not establish that an arbitrarily large function was fully read. File and deadline
grants, current-source checks, invocation uncertainty and actual truncation/omission reporting
remain authoritative.
Existing query evidence orders endpoint intake; bounded delegation traversal keeps the original
workspace authority and budgets. Pack uncertainty retains closed omission reasons; existing
Activity Log uncertainty, physical-read and final-prompt counts describe the observed result.

The closed `retrievalIntent` vocabulary is `project-metadata`, `repository-overview`,
`targeted-code-search`, `diagnostic-search`, `conversational-follow-up` and `clarification-needed`.
An eligible `conversational-follow-up` retains the previous targeted or diagnostic intent for
planning; concrete new targets and new traces classify independently. The registered completed
and clarification operations retain the actual turn classification.

Final grounded publication reuses `chat.response.message` after governed memory attachment. Its
optional `uncitedMemoryContextMarkerCount` counts the final structured marker, and
`memoryContextDisposition` is closed to included/excluded/not-requested. The assistant identity
and originating request retain the existing causal link. Candidate counts and model-authored
marker prose cannot stand in for actual memory inclusion; no memory or answer body enters logs.

`client.scope.notice` records scope narrowing, widening, folder pinning and adding missing evidence
under the notice's client correlation. Its closed `reason` is `narrowed-to-file`,
`narrowed-to-directory`, `widened`, `pinned-folder`, `missing-evidence-added`, or, for the
plain-language AppData sensitive-data notice that informs without blocking (#4437),
`app-data-contained` (the folder holds an `AppData` folder) and `app-data-selected` (the folder is
part of one). `scopeKind` is `workspace-root`, `directory` or `files`; `pathCount` counts selected
scope-relative entries.
The existing timeline carries these dispositions and counts without scope paths or notice text.

`client.evidence.inspected` records `summary-expanded`, `file-table-opened` or `manifest-fetch-failed`
under the inspection's client correlation. Optional `readFileCount` and `omittedFileCount` describe
manifest records and do not certify model-sent files. A manifest fetch failure emits WARN with the
existing closed `errorKind` header and bounded `errorClass`, `frames` and `causeChain`; the other
reasons emit INFO. Inspection evidence remains body-free.

`search.connected-context.answer-details` records answer kind, observed citation behaviour,
declaration counts, repair disposition, and actual follow-up trigger, pass/admission counts,
outcome and configuration disposition. Technical failures retain the existing closed error header,
reduced frames and causes. Initial synthesis, marker repair, follow-up and their gateway transport or
context-window retries share at most two physical adapter attempts, the original cumulative output
grant and the remaining elapsed grant. Each prompt must fit the current model and caller input caps;
previous prompts never consume those caps (owner decision 2026-11-11, ADR-0137 D2).
Admission occurs before each actual dispatch and spend reservation. Recorded input retains the
greater of the canonical sent prompt estimate and reported usage, including discarded attempts.
Measured partial output survives a discarded attempt, while uncertain failed stream output retains
its requested cap. These conservative output charges are distinct from provider-measured usage.
Caller attempt/cap refusals use nonretryable `GATEWAY_ATTEMPT_ADMISSION_DENIED` and HTTP 403;
streamed notices retain the same code. The localized request-limit notice distinguishes those
refusals from `GATEWAY_CONTEXT_OVERFLOW` without asserting exact unknown output consumption.
Prompt fitting retains separate model and caller input caps for each request. Mandatory overhead that
fits the model but exceeds the caller allowance uses the caller refusal; overhead that exceeds
the model retains context-overflow handling. Best-effort citation repair keeps the completed
answer when its current prompt does not fit, its cumulative output grant is exhausted, or no
synthesis attempt slot remains. Citation
repair only inserts markers through the same admitted, turn-metered model port, without offering
a catalog or entering the tool loop. Unexpected tool-call output is refused and charged; current
readiness, authority, cancellation and synthesis/spend grants remain binding. The existing
answer-details event records its disposition.
Unrelated gateway retries and separately bounded entailment/embedding stages retain their existing
contracts without supplying another synthesis attempt. Normalized output is buffered before
publication; rejected declarations cannot escape through streamed chunks. The existing allocator's
high/exceeded pressure refuses follow-up. `KEIKO_CONNECTED_FOLLOW_UP_PASSES_MAX` defaults to `1`;
explicit `0` disables it, and other explicit values fail closed to zero passes with an invalid
configuration observation. See [ADR-0180](docs/adr/ADR-0180-bounded-connected-folder-follow-up.md).

Support analysis joins these siblings rather than assuming every metric appears on the completed
line. An answered follow-up disposes the initial unread declaration for its original source and
logical turn even if the selection fingerprint changes. Missing historical fields remain unknown.
Healthy lexical answers do not become retrieval misses because semantic search is unconfigured.
Optional live semantic refresh separately requires `KEIKO_REPO_SEMANTIC_REFRESH_FILES_MAX`; its
default is `0`, its enabled cap is eight safe fragments, and it never mutates a persisted pod.

Chat context selection emits `chat.context.selected` before the provider call for buffered,
streaming and regenerated turns. Its request correlation joins the compacted/retained history
counts, estimated removed-prefix and summary costs, savings, final estimated prompt cost,
effective input budget and image reserve. This evidence survives generation timeout or
cancellation; the successful-turn compaction manifest remains separate. These are local estimates,
not provider-measured usage, and no conversation or image content is recorded. With memory on it and
the grounded `chat.response.message` also count the standing profile and recall (#4228):
`profileEntryCount`, `profileTokens`, `profileDroppedCount`, `profileRetrievedCount` (profile
facts the question was about, sent once with recall), `retrievedMemoryCount`, `earlierValueCount`
(earlier, superseded values the retrieved memories carried to the answer),
`belowFloorMemoryCount` and `semanticFloor` (the cosine floor in force, only with semantic scores),
never a fact
([MemoriaViva standing profile](docs/memory/memoria-viva-standing-profile.md)).

Gateway admission additionally records `imageCount`, optional `documentCount`, the selected
`imageAccounting` rule, `imageReserveTokens`, `localPromptTokens`, `fallbackPromptTokens`, and,
when present, `reportedPromptTokens` plus schema-adjusted `providerPromptTokens`. PDF document
parts take the same per-part media reserve as images. A positive reported count
replaces the image reserve even when the local text/tool/schema floor determines the final total;
a zero count retains the reserve. The recorded candidates make those decisions distinguishable.

Circuit admission that cannot fit a caller's remaining budget emits `gateway.circuit.wait` with
`budget-refused`, `remainingMs` and `delayMs`; it does not fabricate a provider attempt or retry.
Parallel retryable responses may extend the recovery minimum of the same open outage, while probe
ownership and later circuit generations remain protected. Unchanged admission state does not wake
every waiting caller.

On retries, `reportedPromptTokens` always describes only the current counter response and is
absent when that response has no count. `providerPromptTokens` adds the current response-schema
cost to that raw count; `retainedPromptTokens` separately records the carried measurement floor
plus schema cost. Admission preserves the maximum of local, current-provider and retained
candidates. `counterSource` identifies a winning retained floor as `retained-measurement`, and
`imageAccounting` uses that disposition when only the retained positive measurement replaces the
image reserve. Neither retained value is presented as a new provider observation.

A chat model whose window nobody declared is planned as `contextWindowAssumed` until the provider
states it. `gateway.context-window.probe` records the one-per-deployment window probe (`reported`,
`not-reported`, `failed`, `skipped-spend-budget`) under its own correlation joined by
`parentCorrelationId` to the reading that spawned it. `gateway.context-window.adoption` records the
adopted window with its source (`window-probe`, `provider-overflow`), the previous window and
whether it was assumed, or `stale-deployment` when the stating deployment was replaced.
`gateway.context-window.retry` records the single re-planned retry of an admitted turn, with its
surface and the planned and adopted windows. All three carry a correlation id and a model digest,
never provider text.
`search.prompt.window-fitted` records a Knowledge Pod answer prompt that dropped trailing references
to fit the model (`trimmed`) or could not fit a single one (`refused`), with the reference counts,
the prompt size and the input budget.
`client.knowledge-catalog.unavailable` records the six counts of a Knowledge Pod picker that offered
no usable pod (pods, ready pods, sets, bound, missing, not ready), never a name, path or id.
`search.citations.reconciled` records numeric-reference and file-location reconciliation for
Knowledge Pod, connected-folder, multi-source and hybrid answers under the request correlation.
`citationKind` distinguishes `numeric` from `file`; hybrid answers may emit one line of each kind.
The closed outcome (`cited`, `cited-with-dangling`, `dangling-only`, `uncited`, `refusal`,
`assessment-only`) and reference, attached and dangling counts describe the actual reconciliation.
Assessment-only reconciliation records zero source-marker counts; citation repair leaves the
assessment block unchanged. File lines also carry
ambiguous-marker and dropped-implicit counts. Weak-overlap and grouped-marker counts are optional:
absence means they were not measured on that path, not zero. `gateway.discovery.alias-intersection` carries
the `role` discovery gave each alias (`chat`, `embedding`, `voice`, `rerank`, `unsupported`), and
`gateway.reranker.setup.resolved` records once per committed setup whether a discovered reranker was
`wired`, `kept-existing` or `probe-failed` (at `warn`, with a diagnostic), with candidate and probe
counts. The `inspected` `chat.context.management` line also carries the meter reading's optional
counts: stored and projected history, knowledge-source tokens, the sent and available reference
counts, the last knowledge request (measured and estimated), the system, summary and message shares,
the automatic-compaction trigger, and the assumed-window and pending-probe flags. Grounded
readings also carry the conversation lane budget and unused source capacity separately; a
conversation checkpoint is validated against that lane, not against the entire model window.
`search.entailment.judged` records, per grounded answer the judge read, the judged, unsupported and
undecided claim counts, so the displayed "N unsupported claims" is reconstructable, and
`hiddenProseClaimCount` counts the claims it could not judge because bracketed prose was stripped.
`search.citations.support-settled` records the settled caveat of a Knowledge Pod answer (`none`,
`judge-undecided`, `no-judge`, `unjudged-citation`) with its weak-citation and hidden-claim counts. The multi-source
prompt reports a trim or refusal on `search.prompt.window-fitted` like the Knowledge Pod and hybrid
prompts. `client.answer.copied` records each chat answer copy (`copied` or `failed` at `warn` with
its error kind and frames), whether the answer was grounded, and how many marker groups the copy
removed and kept, never the copied text. `client.answer.speech-prepared` records the same counts
for an answer read aloud in the voice dialogue, under the correlation its synthesis request carries.
`search.answer.assessed` records whether a connected answer carried Keiko's own, labelled
assessment (`none`, `assessment`, `assessment-only`, `neutralized`), under which operator policy
(`allowed`, `disabled`), and the character sizes of the source-backed part and the assessment.
Source-linked observations carry canonical scope/query digests and `phase` (`candidate`,
`accepted-final`); only accepted-final observations describe the delivered answer. Candidate or
unbound historical observations cannot suppress retrieval-miss findings.
A model turn's reasoning share is counts only (#3878): `chat.response.streamed` records the
provider events that carried `reasoning_content` and their bytes (`reasoningEvents`,
`reasoningBytes`); `gateway.chat.completed` and `gateway.stream.completed` record `reasoningBytes`,
the provider-reported `reasoningTokens` (absent when not reported, never estimated) and
`reasoningDisposition` (`none`, `forwarded`, `discarded`); `coding-sidecar.gateway.usage-settled`
records `contentBytes`, `reasoningBytes` and `reasoningTokens` beside `outputBytes`;
`coding-sidecar.gateway.outcome` records the `reasoningFrames` and `forwardedReasoningBytes`
forwarded to the coding runtime, `reasoningWithheld` for a buffered answer delivered without its
oversized reasoning, and on an `output-limit` turn the bound that ended it (`limit`: `answer`,
`reasoning`); and `coding-runtime.history-projection` the `reasoningSignalCount` a history read
prepared for the timeline. OpenCode persists a streamed text or reasoning part only empty and then
complete, so the timeline grows from the runtime's delta events: the same line counts, since its
previous line, the deltas that grew a live part (`liveDeltaCount`), the ones that extended nothing
(`liveDroppedCount`), the parts whose complete text did not extend what was shown
(`liveDivergedCount`) and the events folded into earlier history reads (`mergedEventCount`). A sync
reads and projects only a bounded tail of the newest messages once the earlier pass is committed and
caught up (#4104): the projection plans an anchor message, the read ends there, and the older messages
are carried over unchanged. The runtime completes a streamed part in place, so every message from the
anchor on is projected again; a complete read replaces the tail when the anchor is gone (a revert or
compaction), every 256 tail reads, after a pass cut at the event cap, and while an older message still
holds live text. The same line records how: `readMode` (`tail`, `full`, `verify`, `anchor-lost`),
`readMessageCount` (messages handed to the projection) and `retainedMessageCount` (older messages
carried over). The continuation's complete read stays strict (`history-oversized`). The
reasoning text never enters the Activity Log, a support export, run evidence or Coding History.
Arguments of the governed exact-content tools (`edit`, `write`, `patch`, `execute`, `shell`;
#4009) reach the tool byte for byte: the gateway removes only the configured provider literals
from them, never a heuristic secret shape; every other tool's arguments keep the full redaction. When a literal was removed,
`gateway.tool-arguments.redacted` records the tool-call and changed-string counts at `warn`.
A model answer that exhausted its output budget, or ended after reasoning, without a tool call or a
final answer gets one steered repair from the gateway on a call that asks for it with the explicit
`answerRepair: "steered"` (the coding sidecar route and every round of a Chat tool turn; #3873, F17,
F23, S09 of epic #4173), and the log records it
in closed words only: `gateway.retry.scheduled` names it with `reason=output-exhausted-repair` or
`reason=empty-answer-repair` (`retryable-error` on every ordinary retry), and
`coding-sidecar.gateway.outcome` and `coding-sidecar.gateway.turn-failed` record `repairAttempted`
and, when a repair ran, `repairOutcome` (`recovered`, `exhausted-again`, `empty-again`, `failed`,
naming how the repaired attempt ended) — a line written before the gateway call settled (a byte cut,
a cancellation) omits both, because it cannot know; a repaired turn that failed the same way again
is final for the coding runtime (`runtimeRetry=refused`). The provider usage of the attempts a call
discarded (a repair's first answer, a rejected tool call) remains in the run's cumulative usage
roll-up without a prompt-token allowance, and `coding-sidecar.gateway.usage-settled` names it (`discardedAttemptCount`,
`discardedPromptTokens`, `discardedCompletionTokens`). The correction the model receives is one fixed
sentence, and the failed answer's reasoning is never recorded. For default and shared-history profiles, runtime reasoning fields are
never forwarded directly: the coding sidecar drops echoed reasoning fields and reasoning-only assistant
messages, and `coding-sidecar.gateway.request-validated` counts the dropped messages. By default
prior reasoning is omitted. A qualified provider can explicitly select `reasoningHistory`:
`required-with-tools` restores all previous assistant reasoning when tools are advertised;
`current-turn` restores only assistants after the latest user message. The gateway restores only
completed responses from bounded, session- and provider-bound transient state, independently of
`codingReasoningDisplay`; `reasoningHistoryField` selects `reasoning_content` (default) or `reasoning`.
Missing, expired or ambiguous required state fails closed. Same-generation context refinements
share state; a configuration generation change starts independent state. Full-history providers use a fresh
native Coding session and the existing history replay instead of resuming/forking incomplete
protocol state. `gateway.reasoning-history` records only closed state and counts; reasoning never
enters evidence, logs, history exports or repository files. Identifying echoed reasoning requires
the runtime to preserve part types: reasoning already relabelled as ordinary text cannot be identified from
the wire body. ADR-0137 D8 records the pinned runtime's interrupted-reasoning qualification limit.
A deployment with no such setting is detected, not configured (#4351): an unattributed HTTP 400 on a
tool-turn continuation is answered once with the current turn's retained reasoning restored (the closed
retry reason `reasoning-restore-repair`; the model request only, never a re-run tool, never a replayed
write; a stream only before its first chunk); only a successful retry marks the deployment as wanting
its reasoning back, held in memory for the gateway instance (gone with a generation change, never
persisted or logged beyond the closed states `learned` and `unlearned`) and shown in Settings > Models;
a second rejection surfaces the original error; an explicit setting always wins; the current turn's
reasoning is kept in memory for this purpose only and dropped when the turn ends (a final answer, a
failure or a cancellation of a gateway call; a turn that ends outside the gateway waits for the next
turn of the session or the 30-minute idle TTL). A learned deployment that rejects a continuation which carried its
reasoning is answered once without it (the closed retry reason `reasoning-withhold-repair`, still one
retry per call); when that succeeds the deployment is unlearned, and a second rejection surfaces the
original error and changes nothing.

For the authenticated native Coding path, the separate explicit provider policy
`reasoningContinuation: "required-with-tools"` uses the existing native session as the sole
continuation owner (#4059). It is mutually exclusive with `reasoningHistory` and
`reasoningHistoryField`; its qualified wire field remains `reasoning_content`. The native context
hook reads canonical session context and removes excluded rounds from lowered context before
provider serialization, excluding aborted, unfinished
and foreign-model assistant rounds and orphaned tool results. Existing run and retained-session
route bindings prevent continuation under changed or unproven routes. This native path retains exact
completed reasoning independently of live display, checks the current credential floor, and applies
full byte, context and spend limits. Missing, conflicting, secret-bearing or oversized state fails
closed. It bypasses the shared transient history cache and preserves native resume/fork ownership;
no additional reasoning store is introduced. Activity evidence contains counts and closed outcomes
only.

The text a model wrote beside its tool calls is resent as written, like a standalone OpenCode run
(#3907); only a tool-calling turn without
text goes upstream as `content: null`, and the same line counts the others as
`toolCallTextMessageCount`. The gateway hands reasoning only to a call that asks for it with the
explicit `reasoningDelivery: "forward"` (the coding sidecar route alone); the `coding-workbench`
latency profile selects timeout floors only.

Commit drafts record model-context bounds, compaction, generation count and reuse as counts and
flags on `git.commit.draft.completed`. The same event carries body-free normalization version/rule and bullet, trailer, continuation and marker counts for generated and reused drafts. Each attempted generation also records its own result and normalization on `git.commit.draft.attempt.completed`, so a later repair cannot erase earlier evidence; stream startup retries use the existing `gateway.retry.*`
events. Neither path records customer diffs or generated text.

Closed failure outcomes and positive failure counters that would otherwise be optional context must
be declared with the owning operation's exact `diagnosticWhen` condition. Regression proofs exercise
the actual producer, registered writer and incident query with zero optional context, alongside
healthy controls; ordinary file eligibility exclusions and budget limits are not failures.

All repository-add lifecycle join ids, including discarded settlements, must pass the canonical Activity Log correlation guard. Browser delivery-loss counts enter the shared ledger once after rate admission and before routine diversion. Rate-limited reports carrying loss return 429 so the browser restores their counters for later admission; their server-owned drop must not be counted again as a failed POST. Final pagehide loss reports have their own bounded server budget, independent of routine/failure traffic. Gateway streams settle circuit/spend state, close provider iterators and emit completion before yielding done, since production consumers need not advance again. Commit-draft refusals retain measured prompt bounds and generated/reused outcomes share a body-free key digest.
Repository-add dialogs report the attempt and its live or discarded settlement using the request's
correlation id. Test effect replay under React StrictMode separately from an actual dismissal:
only the latter may discard a response.

The generated registry also publishes the stable implementation-obligation categories and the
failure-class coverage matrix consumed by permanent quality gates. Its release expectation is
100% complete. Exemptions are not comments or wildcards: the sole registry exemption contract is
limited to one registered operation/failure-class pair and requires the operation's owning package
as owner, a technical reason, a linked tracking issue, an unavoidable platform or durability
boundary, and an expiry at most 180 days ahead. It cannot permit unknown fields, prohibited data,
silent loss, or incomplete evidence.

Keep this contract converged in one change. The writer, segmented store, and reader engine belong to
`@oscharko-dev/keiko-activity-log`, which depends only on contracts and security; server and CLI
compose it while domain packages continue to use injected ports (ADR-0179). A runtime change that
affects Activity Log behavior updates the owning implementation, its failure-first regression,
emitted-line and analyzer/replay proof, ADR-0173, ADR-0179, AGENTS.md, this contributor contract,
and directly affected operator documentation as applicable. Saved support reports remain local artifacts
created by an explicit user action. CLI exports enforce owner-private file permissions. Desktop
exports use the browser's configured download destination and filesystem permissions; the browser
may save directly to Downloads without showing a destination picker. This owner-approved desktop
workflow does not claim the CLI's permission guarantees.
publishing or attaching one to GitHub or another external system requires separate explicit user
authority and is never part of logging or export.

Activity Log storage must remain bounded on every intermediate change. The Activity Log is stored as
immutable segments in `<stateDir>/logs/` (ADR-0173 D14). Each process appends only to its own active
segment, sealed segments are read-only, and retention bounds every segment and legacy file by bytes
and age, so total use stays within the byte budget plus the pin quota. Filesystem mutation is
limited to verified owner-private, non-redirected directories and opened regular owner-matched
targets, and only on names in the closed grammar of `keiko-contracts` `activity-log-files.ts`.
Publication never replaces an existing name; rename is permitted only when the filesystem reports
hard links unsupported. Any successor storage design must replace this bound atomically rather than
remove it first.

## Delivery board

Planned work is tracked on the public `Keiko Product Delivery` project; every issue is added to it
before work starts. The issue forms and the pull request template point here instead of repeating
these rules.

- **Structure.** An epic is a coordination container; executable work lives in child issues created
  from the Feature / Task form, never as free-form issues. Every child names its epic in the form's
  Parent Epic field (a free-form body starts with `Parent Epic: #<number>`) and is linked as a
  GitHub sub-issue of that epic, not only referenced in its body, so the board renders the epic as
  a swimlane. Children are ordered under the epic as in its Required Implementation Order; follow-up issues
  join as sub-issues in the right place or move to another epic with a stated reason.
- **Fields before autonomous delivery.** An epic: `Classification: Epic`, `Status: Open Epics`,
  `Workflow State: Triaged`, `Priority: P0 Now | P1 Next | P2 Later | P3 Backlog`, positioned so
  open epics read top to bottom in delivery order. A child: `Classification: Task`,
  `Status: Open Issues`, `Workflow State: New` or `Triaged`, inherited or explicit `Priority`. Both:
  `Human Review Required: No`.
- **Lifecycle.** `Workflow State` is one of `New`, `Triaged`, `In Progress`, `PR Open`, `Blocked`,
  `Waiting for User` or `Done`. When work starts, set the label `status: in progress`, set `Status`
  and `Workflow State` to `In Progress`, and fill `Owner / Agent` and `Branch`. When the pull
  request opens, set `Workflow State` to `PR Open` and fill `Pull Request`; it stays there, with the
  label `status: in progress`, while review findings or gates settle. Only after merge and closure
  evidence does the label become `status: done` and `Status` and `Workflow State` become `Done`.
- **User findings** start as `Status: Open Issues`, `Workflow State: New`, label `status: new`.
  Maintainers add the release-impact triage block, as a comment or in the issue body, when they
  confirm the defect
  ([release-impact runbook](docs/release/release-impact-runbook.md)).
- **Closure.** An issue stays open until its implementation is merged, its review findings are
  settled and its closure evidence is recorded; an epic stays open until every child is closed.

## Pull requests

All required status checks must pass on the current pull-request head before a change can merge into
`dev`. The stable app-bound set is the nine checks below:

1. `ci`
2. `workflow hygiene`
3. `Analyze (actions)`
4. `Analyze (javascript-typescript)`
5. `Build, scan, SBOM, smoke`
6. `Review dependency diff (dev/main)`
7. `ui`
8. `Socket Security: Project Report`
9. `Socket Security: Pull Request Alerts`

The full SonarCloud analysis is not a pull-request check (ADR-0131, amended 2026-11-21). It needs
most of a hosted runner's memory, and its verdict depended on the runner rather than on the change.
A pull request targeting `dev` is held by these checks inside the required `ci`: the
`SonarJS rules on the changed files` step of Core quality, the `SonarJS rules after a rule engine
change` job (every source file, only when the pull request changes the rule engine), and the SonarCloud analysis of its
changed files in `coverage-sonar` (ADR-0131, amended 2026-12-05), which fails on a finding, on a
scanner warning and on the Banking Grade gate, and is skipped only for a Dependabot or fork pull
request (GitHub gives those no SonarCloud credential) and when every changed file is excluded in
`sonar-project.properties`. The local pre-push scan (`npm run gates:sonar`, run by `.githooks/pre-push` once
`node scripts/install-git-hooks.mjs` has been run in the checkout) adds the analyzer rules the
plugin does not ship. It is a local check, not a pull-request check: a contributor can skip it (no
hook installed, `git push --no-verify`), so it never stands in for the CI step.
The full analysis runs on every push to `dev` and on a manual dispatch; a finding there turns the `dev` run
red and is repaired by the next pull request.

`workflow hygiene` runs actionlint, the pinned-SHA verification, zizmor and the OSV lockfile scan as
one context (ADR-0159); the tools, pinned versions and rule sets are unchanged. It also runs the
repository-owned `check:zizmor-anchors` ahead of zizmor, so a line anchor that drifted out of
`.github/zizmor.yml` reports as itself rather than as the finding it silently stopped suppressing. The hosted contexts
and their bounded zero-cost eligibility are recorded in
[`docs/qa/external-quality-gates.md`](docs/qa/external-quality-gates.md).

The required matrix measures a change once. `dev` is protected with linear history and signed
squash merges of up-to-date heads, so the integration commit carries a new sha and the identical
tree sha as the pull-request head the matrix already proved green. The `dev` run resolves that
before any gate starts and reuses that verdict rather than re-measuring identical bytes
([ADR-0178](docs/adr/ADR-0178-reuse-proven-tree-evidence-on-integration-runs.md)). Reuse requires
the merge commit to be that pull request's exact `merge_commit_sha`, the trees to match, a completed
successful `pull_request` run on that head, and that run to have executed every skipped job; any
other outcome runs the full matrix, and the `ci` aggregate still fails closed. The coverage suites
and the SonarCloud analysis are never reused on `dev`: they run on every push to `dev` so that
SonarCloud's branch history stays current (ADR-0178 D1, amended 2026-09-25). Editing a workflow
changes the tree, so CI changes always measure themselves.

The candidate matrix admits PR events only while their payload state is `open`. Open metadata
edits and base retargets retain fresh strict verdicts. Closed/merged metadata edits are rejected
before candidate checkout, including by the aggregate; they do not judge the signed squash commit
using the obsolete PR base/head. Merge groups, protected pushes and manual dispatch retain their
existing paths (ADR-0139 D4).

Only the repository owner account `oscharko` and the integrator account `HendrikD2005` may authorize
and execute a merge into `dev`, including
enabling GitHub native auto-merge. Agents acting under that account operate within the owner's
explicit authorization. Contributors may prepare PRs and repair findings, but accepting their task
does not grant integration authority. No additional approving review is required, so owner-authored
PRs remain possible. Required checks must succeed on the exact current head and every review
conversation must be resolved before integration. Only `oscharko` may dismiss blocking reviews;
approvals become stale when the reviewed changes change. These restrictions are scoped to `dev`.
CodeRabbit reviews every pull request targeting `dev` and every subsequent push with no
auto-pause. Its status is not required because quota can omit a current-head review. When CodeRabbit
does emit an inline finding, GitHub's required conversation-resolution rule blocks merge until its
conversation is resolved. Policy additionally requires the underlying defect to be repaired, or the finding refuted with
evidence that CodeRabbit accepts on the current head; the quota-tolerant interim topology cannot infer code repair merely from GitHub's resolved bit.

`.github/CODEOWNERS` intentionally stays a single flat `* @oscharko` rule. Required code-owner
reviews remain disabled to avoid blocking owner-authored PRs; the branch restriction to the two
integrating accounts controls who may integrate into `dev`.

The hosted performance dashboard and quota-paced reviewer evaluated in ADR-0169 are retired.
Neither has repository configuration, an installed App, a workflow, or a protected context.
Deterministic bundle, latency, retrieval, and performance gates inside `ci` retain merge authority.
No payment method, finding dismissal, or gate bypass is an accepted repair path.

Keiko for Quality is retired by
[ADR-0176](docs/adr/ADR-0176-retire-keiko-for-quality.md). It has no workflow, review profile,
repository variable, credential consumer, or protected context in this repository.

Qodo is retired by
[ADR-0167](docs/adr/ADR-0167-zero-cost-autonomous-quality-gates.md); it is not Sonar evidence.
Sonar is enforced on pull requests by the SonarJS rule step and the SonarCloud analysis of the
changed files inside `ci`, supplemented by the skippable local pre-push scan, and in full on `dev`
after integration. Full mutation runs daily/on demand and reference-machine performance evidence runs
outside the pull-request critical path. Fast semantic-duplication, secret, coverage, static-analysis,
and deterministic performance proxies run in parallel on pull requests. Thresholds and operational details are
in [`docs/qa/autonomous-quality-gates.md`](docs/qa/autonomous-quality-gates.md) and
[`docs/qa/external-quality-gates.md`](docs/qa/external-quality-gates.md).

The rationale for the package architecture, workspace gate, bundled publish model, and 0.2.0 baseline is recorded in
[ADR-0019](docs/adr/ADR-0019-modular-package-architecture.md),
[ADR-0020](docs/adr/ADR-0020-workspace-tooling-and-architecture-gate.md),
[ADR-0021](docs/adr/ADR-0021-publish-strategy-bundled-monorepo-product.md), and
[ADR-0025](docs/adr/ADR-0025-forward-only-0-2-0-modular-baseline.md).

UI-facing features must use the existing i18n API instead of hard-coded user-visible strings. Every
new or changed string lands in English and German together, in the one catalog its component reads:
the shared `packages/keiko-ui/src/lib/i18n-messages.en.ts` / `.de.ts` pair, the optional-widget pair
`i18n-messages.optional.en.ts` / `.de.ts`, or a feature catalog next to the component
(`*-i18n.en.ts` / `*-i18n.de.ts`, a single-file `*-i18n.ts`, or `*-i18n.messages.json` with both
languages per key, such as the Settings catalog). Never copy a key into a second catalog. Pull
request CI runs `npm run check:ui-i18n` to enforce this guard before review and merge.

Version numbers, the release train, the release criteria and the changelog follow the
[release policy](docs/release/release-policy.md). From 1.6.0 on, every release has a curated,
user-facing entry in the root `CHANGELOG.md`, and its GitHub Release uses the same text; earlier
release notes stay in GitHub Releases.

## Troubleshooting documentation

Operator-facing failure modes live in [`docs/troubleshooting/README.md`](docs/troubleshooting/README.md).
When adding a new entry, copy [`docs/troubleshooting/_template.md`](docs/troubleshooting/_template.md)
and follow the **Symptom**, **Root Cause**, **Diagnostic Steps**, and
**Resolution** structure. Do not include API keys, customer data,
internal endpoints, or unredacted log lines in examples.

## Platform tiers

macOS and Windows are the parity platforms. The Linux desktop package is a community tier
(owner decision of 2026-11-12, [ADR-0183](docs/adr/ADR-0183-linux-desktop-community-tier.md)).
Qualify a new or changed operating-system feature on macOS and Windows. On Linux it reuses an
existing implementation or reports itself unavailable and fails closed. Keep the `linux-x64`
archive, the existing Linux capabilities and their CI jobs green. A contributed Linux implementation
is reviewed under the usual rules, but it never blocks a macOS or Windows delivery. Linux remains
the development and CI platform.

## Coding mode availability

The owner decision of 2026-09-27 exposes all three Coding Workbench modes on a normal installation
without extra configuration (ADR-0124 D2, ADR-0163 D7). The default selected mode remains Ask for
approval. Explicit narrower deployment ceilings and every mode-independent denial remain enforced.
Do not propagate Coding's availability default to Memory: its absent-configuration ceiling stays
`governed-assist` for policy projection and standing maintenance; since #4206 it holds routine
facts for review only when an operator configured it explicitly (ADR-0146 D2). Regression coverage must exercise
both production composition and these consumers when changing this wiring.

## Support reports

For local defect evidence, use `keiko support export --incident <id>` or a correlation selector.
Manual UI and CLI export remain available when all retained incident slots are occupied: the
canonical exporter can use a transient descriptor without stealing in-flight reservations or
widening retention. Completed candidates may roll over at byte pressure; in-flight reservations
remain protected. Exporting stored server evidence requires an authenticated app session.
Confirming a valid session refreshes its scoped cookies using the same bearer; it neither mints
authority nor extends registry expiry. An unpaired or offline browser can still create and download
a limited report from validated body-free client failure facts, without accessing stored server
evidence.
The canonical owner-private report has embedded integrity, a 10 MiB hard ceiling (`--max-bytes`
may only lower it) and explicit sufficiency. `--out` names a private directory, never a file; the
filename always uses the fixed product/schema/incident/date class. Inclusion flags and raw-log or
legacy bundle input are refused. Validate a manually received file offline with
`keiko support analyze FILE --json` before agents use its machine view. New reports use artifact-local
ordinal references: the UI Support ID is only a local export/query selector. For a received report,
select `incident.correlation.rootCorrelationId` or an exported timeline reference from the unfiltered
analysis before using `--correlation-id`; no original-to-exported mapping is included. Follow
[the support workspace guide](docs/observability/support-workspace.md). Nothing is sent by these
commands. `npm run set-version` regenerates the historical registry snapshots the analyzer selects
from, so a release needs no extra step.

## Files and Editor navigation

Explicit folder selections in the New Window dialog and Editor root picker preserve
the selected root through the existing `coding-repository` presentation binding.
The same behavior applies to Git repositories and ordinary folders. Task-bound
windows retain the active workspace projection and allow navigation within it;
explicit repository Files windows also allow path changes. Back/Forward history is
bounded and clears on task-bound root switches. Files titles reflect their resolved
root; an empty Editor names its project. Navigation and directory reads record
body-free client stage lifecycle evidence on the existing Activity Log.

Files directory responses identify the actual guarded canonical root. Child responses can
establish that identity before a root response; old root responses cannot reverse it. Per-path
read ownership also rejects older same-root listings and replies after unmount, while ordinary
identical reads remain shared. When an unchanged alias
resolves elsewhere, outstanding child reads cannot restore its previous tree or selection.
Explicitly forgetting an ambiguous failed connection while retaining canonical Chat sources
releases that edge's failed admission hold only. Pending source work cannot be forgotten through
this recovery action; unrelated source holds remain in force.
A mounted Chat's runtime conversation identity remains valid before its window cfg id persists;
refresh admission and failed-edge recovery resolve that same identity.
Initial binds hold admission before edge creation. Failed equal-root navigation reconciles with
fresh canonical state. Retired owners release settled failed holds only; timeout-blocked work
and failed compensation retain their existing settlement/recovery boundary.

The existing Files scope-decision Activity Log records `root-normalized`, `root-replaced` and
`request-superseded`, joined to directory-read correlations without paths or source bodies.
Connected Files navigation additionally cancels the bound response before a delayed scope ACK.
Per-source admission holds in the existing Chat runtime preserve drafts and block sends and
regeneration until the current intent succeeds. Pending, applied, failed and send-refused intent
decisions share the serialized mutation's body-free Activity Log correlation.

The ordinary Editor is human-operated. The owner decision of 2026-10-03 retires its agent
presence/history, incoming actions, selection-to-chat handoff and Chat **Apply to editor** command.
Keep the existing manual edit/save/format/history flow and content-free dirty-buffer protection.
Safety-state publication does not grant an agent a live bridge or an executable Editor session.
Chat repository search and the separate Coding Workbench keep their own existing behavior; shared
runtime code still used by those consumers is not part of this retirement. See
[ADR-0061](docs/adr/ADR-0061-browser-editor-agent-bridge.md).

### Managed MCP provider changes (ADR-0181)

Keep official MCP SDK imports inside `keiko-mcp`, whose internal dependencies are contracts
and security only. Provider and log ports come from server composition; catalog/binder
admission remains mandatory. Verify modern protocol metadata, request-local context, schema
and drift refusal, cancellation, registered Activity Log evidence and the architecture
negative fixtures. Preserve the operator MCP registry and OpenCode compatibility.

Central external MCP OAuth belongs to the shared Settings/connection owner. Chat and native
Workbench runs use the same server definition and encrypted custody; the native production
binding receives only a run-bound relay capability. Preserve issuer/resource/scope binding,
one-use app-session-bound callbacks, credential-generation revocation and no-replay semantics.
Changes to tool metadata must be refused before dispatch even without notifications. Include
real SDK, restart/revocation and browser proofs; legacy native OAuth tests do not replace them.

**Document retention and npm delivery (#4157, #3582).**
Chat's extracted document text belongs to its admitted user message in the existing private store;
keep the visible draft separate, redact before persistence and prompt use, include attachment text
in history accounting/compaction and the existing private recall index, and keep evidence body-free.
Publish staging keeps external ownership in vendor archives and the root, while the physical npm
bundle omits equivalently promoted external edges. Preserve required/optional reachability and
qualify project npm, isolated global npm and Yarn installs without bundling the external closure.
