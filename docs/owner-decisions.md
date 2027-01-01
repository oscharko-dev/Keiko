# Owner decisions: long form

The full text of standing owner decisions and product constraints that [`AGENTS.md`](../AGENTS.md)
§1 summarizes in one or two lines each. The text moved out of AGENTS.md on 2026-11-23 without
content changes. Read the matching entry before you change that area. Where an ADR is named, the
ADR is the architectural record; this page keeps the binding detail agents previously found in
AGENTS.md.

## Model activation (2026-11-28, amended 2026-12-18)

Verbatim (German): "eigentlich ist es so gewollt, dass die aktivierten Modelle sich gemerkt werden
und nur beim Erststart oder wenn irgendein Update durchgeführt wurde, wo es sich nicht verhindern
lässt, die Modelle wieder aktiviert werden müssen. Also eigentlich sollte sich Keiko einmal
aktivierte Modelle merken."

Amendment 2026-12-18, verbatim (German): "wenn der Erststart erfolgt ist und die Models hinterlegt
sind, muss sichergestellt werden, dass Keiko das nicht mehr vergisst, wenn neu gestartet wird, der
Browser gewechselt wird oder sonstige Dinge passieren. Außer natürlich, wenn neu installiert wird,
also komplett weggeschmissen wird alles."

Binding rules: Keiko remembers a model a person activated in Settings > Models (or the Coding
Workbench notice). The record is bound to the installation and the model's configuration and
credential digest, and is restored at the next start without sending any request (startup loads no
model). An update keeps it. Only a first start (a new installation), a changed endpoint, model or
credential of that model (a configuration saved again keeps every unchanged model), Deactivate, or a
proven failure of the model discards it and requires a new activation; a failure after an update
shows the calm activation hint, never an alarm. The model choices follow the same rule: the server
keeps the Coding Workbench's model and the default model of a new Chat, so another browser, port or
an update still offers them (#4849).
A tool-calling proof is never inferred from the record. Activation stays the person's act: Keiko
never activates a model by itself. Amends ADR-0171 D2.

## Standalone connector distribution (2026-12-02)

The standalone Jira and GitHub MCP servers ship as one shared npm package beside the Keiko product
bundle. Keiko itself contains both connectors and requires only its own installation. The
standalone package contains two stdio entry points and uses the same connector implementations.
The release owner decides how to bootstrap the first npm publication. See [ADR-0186](adr/ADR-0186-standalone-connector-mcp-servers.md).

## Repository credential relay (2026-11-22)

In every mode a native Coding run reads dependencies from the Maven and npm repositories the person
configured, through Keiko's repository credential relay (owner decision 2026-11-22, ADR-0184 D6).
Below Full access it is the one path to those repositories, beside the read-only Maven cache, and
gives the run no network route of its own: Keiko makes the read. The build command keeps its mode's
disposition; the relay read itself needs no approval.

## Coding Workbench availability and Memory learning (2026-09-27)

A normal installation offers all
three modes without extra configuration; its Coding ceiling defaults to `autonomous-delivery`.
The selected mode defaults to **Ask for approval**, and a saved human mode selection remains a
selection, not an installation side effect. Explicitly configured narrower ceilings still apply;
invalid explicit values fail closed. This availability default is scoped to Coding: Memory retains
its explicit deployment ceiling or `governed-assist` for its mode and standing maintenance; only an
explicitly configured `governed-assist` ceiling refuses routine capture (#4206, #4214). See ADR-0124 D2 and ADR-0163 D7. A person's own clear "Merke dir" or "Vergiss das" in a Chat is
their decision, not unattended learning: it acts at once in every mode, after the hard denials
(ADR-0146 D4b). Routine private facts learned from natural conversation are used without approval in every mode
(team and project facts keep the mode rule until project memory), and a correction replaces the old
fact; confidential content is refused. Deterministic checks on the
person's own words admit them, and they never replace a clear statement (ADR-0146 D2, D4c).

## Files and Editor folder bindings

Explicit Files/Editor folder selections use the existing `coding-repository` presentation
binding for Git repositories and ordinary folders alike. Task-bound windows retain the active
workspace override and navigation within that root. Never let a Files title name a configured
root while its tree shows a different resolved root. Folder navigation and reads record body-free
client stage lifecycle evidence on the existing Activity Log (ADR-0090 D4).

## Ordinary Editor scope (2026-10-03)

The Editor is a human-operated file
editor. Its agent presence/history, incoming action execution, and Editor/Chat handoffs are
retired. Preserve manual file operations and the ownership-bound, content-free dirty-buffer
safety state; that state must never make the Editor discoverable or executable as an agent
session. Chat repository search and the separate Coding Workbench are outside this retirement.
Shared runtime contracts remain only where active consumers need them (ADR-0061).

## No prompt-token cap (2026-11-11)

No Coding run, Chat tool turn,
agent run or CI repair carries a cumulative prompt-token allowance; every agent step resends the
whole conversation, so any fixed sum ends healthy long runs. Cost control is the operator-configured
Model Gateway spend ceiling. Per-request context-window fitting, output limits, duration, tool-call
and patch budgets remain. Never reintroduce a token-count quota; a better guard against a model
that loops unnoticed is tracked in #4346 (ADR-0137).

## Work-ending limits (2026-11-24)

Keiko runs on the customer's own self-hosted models, so there is no per-call cost, and a fixed limit
that ends healthy long work protects nothing. A long analysis stopped unfinished at a Coding run's
256-call allowance; a review of the product then raised every bound that can end or cut short
ordinary work:

- A new Coding run gets the longest supported duration (480 minutes; the setting
  `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES` can only shorten it) and 10,000 tool calls, which only
  a runaway loop reaches. A Chat tool turn gets the same 480 minutes and 10,000 calls, and admits a
  call against the transcript's actual size, not the sum of every earlier call's worst case.
- The model path waits as long as the run may live: a provider outage no longer ends a run after
  about 20 minutes, a slow first byte gets 15 minutes, and a turn may write and reason more
  (ADR-0137, the model gateway).
- Verification steps, dependency installs, a person's approval, Jira and MCP reads, governed tool
  round trips, repository instructions, Atlassian sync scopes and Knowledge discovery got bounds
  sized for real work (the owning ADRs and code name each value).
- One command a person starts in the terminal, a task run, a container run or a Coding run's
  governed command tool may run 30 minutes, as long as one verification step (was 30 seconds, and
  2 minutes in the Authority Envelope); `COMMAND_RUN_MAX_DURATION_MS` in the server owns it.

A bound stays where it protects memory, security, the model's context window (read windows, tool
output, request size) or stops a runaway loop. Trimming a conversation to the model's context window
is shown to the person, never silent. Never lower a raised default to ration ordinary work; the
person's Stop and the hard denials remain the guards.

## A run that ran no check is not a failed run (2026-11-28)

A finished multi-hour review or refactor ended as "failed" with the notice "Änderungen nicht
geprüft" and a "Prüfung nachholen" button because no verification ran after its last code change.
The owner ordered that notice and button removed. A run whose only verification gap is
`no-check-run` now settles with the outcome its turn reported (`succeeded` stays `succeeded`),
without a failure code; the gap is recorded body-free on the Activity Log (the `not-evidenced`
continuation line with `gap: no-check-run`) and the task still hands the verification debt on to its
next follow-up; that hand-off lives in memory only and does not survive a restart. Keiko still asks the model once to repair a failed check. The gaps that are real
failures keep failing exactly as before: `check-failed`, `check-not-started` and `budget-exhausted`
settle `failed` with `verification-not-evidenced`, shown as the ordinary "Coding run failed" with
their gap sentence. A run stored by an older version with `no-check-run` still loads and renders as
that ordinary failed run; no enum value or column constraint was dropped. See ADR-0137 and ADR-0124.

## Every attachment format is accepted (2026-11-29)

The owner asked for every document format to be accepted in Chat and the Coding Workbench, and
rejected the alternative of declaring every model able to read every file: a model that does not
read PDFs would fail or invent content. So the format never refuses a document; the model's own
input does not either. A PDF goes as itself only to a Workbench model that declares document input
(`supportsDocumentInput`); every other document, and a PDF for any other model, reaches the model
as its text. The browser reads a text file itself; any other file is read once by
`POST /api/desktop/chat/attachments/text`, which uses the Local Knowledge parsers (PDF, Word, Excel,
PowerPoint, HTML, CSV) and takes a file none of them reads as text when it is valid UTF-8 without
NUL bytes. A file no text comes from (a scan, a password-protected or a binary file) is named to the
person with its reason and left out of the message, never sent as a file the model cannot read.
Images still need a model that takes images, because Keiko does not read text out of pictures. An
SVG file is XML text and goes as that text, read in the browser, never as a picture: Keiko never
draws an attached SVG (it can carry script) and never sends it as an image part, which image models
do not take anyway. The reader stores nothing and keeps the content projection (the credential floor by
default). The text is not copied into the Workbench's working folder: writing into the person's
repository would change their Git state.

## Every tool call shows what went in and what came back (2026-11-30)

The owner opened a finished Coding run and found the rows of a file edit and a task-list update
empty: the feed carried a shell's command and output, but no other tool's arguments or result. He
asked for everything the runtime delivers from the model to be shown, the reasoning, every tool call
and its result, a failed call's result included, each folded until opened. So every OpenCode tool
row carries, beside its closed facts, the arguments the model sent it as indented JSON (`input`, up
to 4,000 characters; a shell keeps its `command`, a subagent its agent, task and prompt), what it
returned as first and last lines (`output`: a file change's diff from the runtime's `metadata.diff`,
any other call's returned content) and the error message it returned. A failed call opens by
itself; a successful one stays one folded line. These texts follow the content threshold: the
credential floor at the source, the deployment's own secret values removed again when presented,
rendered as text, shed and held like a command when the feed's budget is tight, and never written to
the Activity Log, Coding History or any evidence, which keep counts and closed facts (the tool-detail
read records `hasInput`). The runtime's error type, status, provider body and every other metadata
field stay out, and a question's arguments and answers stay in its question card, not in the tool
row. See ADR-0137.

Configured MCP tools in Chat show a disclosure for completed exchanges with an admitted
catalogue reference and MCP text content. The input and text output come from the server-redacted
transcript. Keiko renders returned text as plain text, leaves out private metadata and binary
resources, and keeps the existing unavailable-view guidance for unsupported results.

## Knowledge Pod scope (2026-11-04)

Knowledge Pods use local storage and have
no sharing roadmap or sharing placeholders. The ordinary Create Knowledge Pod dialog asks only
for a name; the existing server-side `standard` default supplies model-use policy. Model routing
belongs to the central gateway configuration. Local pod storage does not imply local model
providers. Preserve existing model-use policy, containment and audit guards; see
[Knowledge Pods](local-knowledge/knowledge-pods.md).

## Second `dev` integrator (2026-12-04)

The GitHub account `HendrikD2005` may merge pull requests into `dev` and arm native auto-merge, under
the same preconditions as the owner account `oscharko`: every required check green on the exact
current head and every review conversation resolved. No other account integrates into `dev`.
Branch protection on `dev` allows pushes only from these two accounts; it grants no bypass of a
required check or review rule. Publishing a release and dismissing a review stay with `oscharko`
(ADR-0135).

Integration goes through native auto-merge only (2026-12-21, #4931): a head merged before its
required checks concluded leaves jobs without a result, so `dev` runs those (ADR-0178 D9) and the
release waits for them (Keiko 1.7.2, before D9: more than 60 minutes). Auto-merge merges the moment the checks
succeed on the exact head (ADR-0178 D8).

## Pods are configured in one place (2026-12-03)

A Jira Pod and a GitHub Pod are created, checked, renewed and removed in the Knowledge Pods hub
and nowhere else, as a Knowledge Pod is. Central Settings has no connections tab and offers no
second copy of a Pod or of the connection behind it; Settings keeps the MCP servers, which are
foreign servers and not Pods. A GitHub Pod is created like a Jira Pod: label, base URL and token
in one form, then the repositories. The connection behind a GitHub Pod has no page of its own, so
its token is checked and replaced from the Pod's card and is removed with the last Pod that uses
it (ADR-0128 D2).

## GitHub review publication requires confirmation (2026-12-04)

Chat and Workbench ask the person to approve the exact review in every autonomy mode. The same
rule covers publishing a review comment, approving a pull request, and requesting changes.
Confirmation shows the target, head commit, base branch and commit, review kind, full body and inline comments. Staging is
local. Replies to existing review comments follow the ordinary connector policy. A published review
includes a visible “Prepared with Keiko” disclosure. A template can omit its own provenance details.
See [ADR-0128 D4](adr/ADR-0128-atlassian-connector-authority-and-security-design.md#d4--action-class-mapping-table).

## Linux desktop is a community tier (2026-11-12, amended 2026-12-18)

Keiko promises feature
parity for macOS and Windows only. Design, implement and qualify new or changed
operating-system features (supervision, sandbox and egress confinement, credential storage, file
ownership, native dialogs, launcher, installer, update handoff, runtime activation) for those two.
On Linux such a feature reuses an existing implementation or reports itself unavailable through
its existing closed disposition and fails closed; never block a macOS or Windows delivery on Linux
qualification. Since 2026-12-18 (#4851) `keiko-linux-x64.zip` is no longer built or published: no
customer used it. Release only `windows-x64`, `macos-arm64` and `macos-x64`; a Linux install that
asks for an update is told to use the npm package. Existing Linux capabilities, tests and CI jobs
that development and CI use stay, and a red Linux job is fixed, never skipped. Linux
remains the development and CI platform (§3, §9). See
[ADR-0183](adr/ADR-0183-linux-desktop-community-tier.md).

## Local browser connection

Local browser connection uses the trusted native launcher and existing single-use fragment
redemption. The one-click open request returns only a closed outcome, never proof or cookies;
preserve server-owned destinations, fixed browser targets, launch bounds and authenticated APIs.

## Desktop layout restoration

Desktop layout restoration is bound to the current UI database's existing persisted installation
identity. Preserve the same-store restart path; never replay unowned browser window references
into another data store or clear chats and files to hide a broken restoration (ADR-0027).

## Standalone folder package (2026-11-17)

For workplaces where nothing may be
installed, Keiko ships as one folder: the portable payload, every file unchanged, with start and
stop files around it (`scripts/build-standalone-package.mjs`, ADR-0121 D9). It starts with
`keiko portable launch --in-place`: no managed setup, no registration, state in
`~/.keiko-standalone`, nothing downloaded at start. It declares itself managed outside the app
(`KEIKO_PORTABLE_MANAGEMENT`), so the app reports the existing `portable-it-managed` disposition
and never offers the portable setup. Never modify the payload inside a package, never let the
folder form perform or suggest an installation, never let the program folder become a working
folder (every folder launch declares `KEIKO_LAUNCH_FROM_PROGRAM_FOLDER=1`; the program folder is
the launch directory, the payload's `app` folder or, in the npm form, the package folder itself;
the server seeds no default project from it and the read surface refuses it as a root, so it is
listed unreadable and is never a window's starting folder or a coding repository, while a Chat
started without a folder is still kept there; `keiko.config.json` and `*.vault` are credential
names of the sensitive-path denial, kernel-enforced for native commands, wherever they lie), and
never weaken the operating system's download
checks to make a package start: an administrator removes the download mark before internal
distribution. A team's `keiko.config.json` beside the start files is an administrator-owned
input; Keiko adopts it and seals its key, and never writes to it (ADR-0046 D5). Every stable
`latest` release carries the generic package of each desktop target as `keiko-<target>.standalone.zip`,
built and attested in the stable-tag run (`scripts/build-folder-release-assets.mjs`). A folder
package's name keeps the dot before its form: shipped updaters read every dot-free `keiko-*.zip`
release asset as an update archive and refuse a release with one too many.

## npm folder package (2026-11-18)

Where an npm registry, often an internal
mirror, is the approved way in, the same folder form ships without the program: the release's
Node.js runtime, a `package.json` that pins `@oscharko-dev/keiko` exactly and a lockfile with a
public-registry sha512 integrity for every package npm downloads
(`scripts/build-standalone-npm-package.mjs`, ADR-0121 D9). Its first start runs
`npm ci --ignore-scripts` into the folder's own `node_modules` from the registry the folder's
`.npmrc` names, then `keiko start` with the same state, management declaration and provisioned
configuration as the folder package. Never write outside the folder and the state directory,
never run an install script, never ship a lockfile without those integrities. The
administrator's access step (`Zugang speichern`) writes `keiko.config.json` from the
configuration Gateway Setup saved and gives the team token only to the gateway connection Gateway
Setup verified; a provider or reranker with its own connection is refused, never given that token.
The Windows form locks `@oscharko-dev/keiko-coding-runtime-win32-x64` exactly like the macOS
forms (published 2026-11-20, #4068).
The folder carries the release's Node.js runtime without `include/`, `share/`, CHANGELOG.md and
README.md; every kept file stays the archive's, byte for byte. `keiko start` prints one line when
the running Node.js is outside the `engines` range of the package's own manifest and records the
closed `nodeSupport` value on `process.started`; it never refuses the start.
It is no product release asset (its lockfile needs the integrity npm reports for the published
version), so a release owner runs `npm-folder-publish.yml` after a release: it starts every
package on its own platform (`scripts/testing/qualify-npm-folder-package.mjs` on `macos-26`,
`macos-15-intel`, `windows-2025`) and only then publishes the exact tested ZIPs as the attested
GitHub prerelease `npm-folder-<version>`. That prerelease is a transport, never latest, and grants
no update trust; keep the dot before the form in the asset names.
The form is qualified when it is published (2026-11-22): on a pull request the macOS
standard-account forms job defers it and certifies nothing, and the publication run defers no form
([`docs/qa/macos-delivery-forms-standard-account.md`](qa/macos-delivery-forms-standard-account.md)).

## Portable updates without an Apple Developer subscription

Portable updates must not require an Apple Developer subscription (ADR-0121 D7). Verify macOS
handoff copies against the exact current artifact digests in the validated plan after managed
registration admission; preserve candidate authenticity, containment and process ownership.
Optional Apple signing evidence must remain truthful and cannot become a hidden update gate.

## Content threshold (2026-11-04, supersedes the opt-out of #4098)

Keiko runs on
the user's own device and its stores never leave it, so what a person reads and what the model
receives lose only the credential floor by default. `KEIKO_CONTENT_REDACTION=on` lowers the
threshold back to the strict projection; `off` or an absent value preserves; an unrecognized value
warns and keeps redaction. The server resolves it once at startup into the deps graph
(`chat.content-policy.resolved`); no package reads it per request. `deps.redactor` and the Chat
model ports follow it, including tool arguments a person reads and the tool transcript. The
OpenCode runtime is its own producer and always receives the model's output preserved (owner
decision, 2026-10-27). `keiko_research_fetch` arguments leave for the public internet and keep the
full redaction. Evidence, audit records, memory proposals and Quality Intelligence stay on
`strictRedactor`; Coding repository search, Coding History exports and support exports keep their
own redaction.
The floor always goes: configured secret literals, private keys, URL credentials, `Authorization`
header values, encoded-looking Bearer/Basic values, JWT-shaped bearer tokens and known token shapes.
Workspace authority, containment, deny-lists and budgets are unchanged. See ADR-0003 D7 and
ADR-0022 D4.

## The Activity Log carries no personal data (2026-11-04)

Its content leaves the machine in support reports a person exports, so its sink over-redacts: a
value holds no space, and a name, IBAN, telephone, card or account number, date with a year, IPv4
address, remote URL or host, or personal field name is refused whatever field carries it
(`log-redaction.ts`, `activity-log-label-policy.ts`). Never loosen this to keep a value readable:
emit a count, a closed value or a digest instead.

## Syntax-preserving source redaction

Source redaction preserves TypeScript/JavaScript and Java syntax at the shared security boundary;
syntax metadata never exempts credential literal data or configured secrets. JSON/JSONC and YAML
use parsed value boundaries. Ordinary unified diffs reuse the canonical parser at the contracts
leaf and separate native old/new images; unsupported fragments fail closed. Plain prose is not
inferred as source: error recovery counts a declaration only at a statement boundary with a header
its grammar allows, and a Markdown list item is judged on its own text (ADR-0022, #3900). Only the
raw Git diff view of the user's own repository keeps syntax-refused hunks readable under the
credential floor (owner decision 2026-10-28, #4114; ADR-0022). Streaming retains unresolved credential/source context until it can
publish safely; cancellation discards pending text. Failed source projection is unavailable evidence,
not a complete source. Keep diagnostics body-free and regenerate the existing operation registry.

## Document retention and npm delivery (#4157, #3582)

Chat's extracted document text belongs to its admitted user message in the existing private store;
keep the visible draft separate, redact before persistence and prompt use, include attachment text
in history accounting/compaction and the existing private recall index, and keep evidence body-free.
Publish staging keeps external ownership in vendor archives and the root, while the physical npm
bundle omits equivalently promoted external edges. Preserve required/optional reachability and
qualify project npm, isolated global npm and Yarn installs without bundling the external closure.

## Workspace zoom in the header, no window launcher (2026-11-30)

The workspace canvas fills its whole frame: no control row is reserved under it, and there is no
"New window" button and no window-launcher dialog. The workspace zoom (zoom out, fit to windows,
percentage with reset, zoom in) sits in the header, left of the layout tools. The left rail is
where windows open: New chat, then Files (which asks for its folder in the New Window dialog),
then Chat History and Coding History below a gap, then the tool groups. Editor and Knowledge Pod
open from their rail entries. Do not bring back a launcher button, a launcher palette or a control
row under the canvas.

## Parallel Chats and Coding Workbenches (2026-12-12)

Up to five Chats and five Coding Workbenches are open at once, each working independently. One
configuration value bounds both: `KEIKO_PARALLEL_SESSION_LIMIT` (default 5, at most 16), reported on
`/api/health`. Opening one more shows a friendly, localized notice that lists the open windows of
that type with a direct way out, never a silent failure. Each Workbench keeps its own selection and
visible run. The shared runtime binds the workspace, supervision and activity to the run (ADR-0187).
Several Workbenches may open the same repository. Keiko keeps the person's local or worktree
choice and creates worktrees only on explicit request. A Git operation that meets another one's
index lock reports a clear message to try again. The long-term target is limited only by model
capacity and machine resources, with a Workbench runtime that can run on another machine.

## Failed-check logs follow GitHub's one redirect (2026-12-08)

Keiko explains a failed check from the end of its job's own log. GitHub serves that log by
redirecting the API request to its log storage, a different host. From 2026-12-08 on, Keiko follows
that one redirect, and only for a failed job's log route, under these rules (ADR-0128 D3):

- HTTPS only, no user information, a bounded address that does not spell the credential; for
  GitHub.com and Enterprise Cloud only GitHub's own storage hosts, for an Enterprise Server any host
  its egress policy admits.
- No `Authorization` header and no GitHub header go to the storage host; the signed address carries
  the access.
- Through the connector's governed egress for the connection's own address class; a second redirect
  is refused.
- Only the log's end is read into memory (64 KiB of at most 16 MiB) and only the lines up to the last
  error mark reach the model (at most 40 lines, 2 KiB, two jobs per read), as untrusted text with the
  credential floor and redaction applied.
- The Activity Log records the outcome, the storage class and byte counts, never the address or the
  log.

A run's log archive (a ZIP of every job's logs) is not read: Keiko does not unpack untrusted
archives, and the job logs answer the same question.

## Memory logic stays out of the chat path (2026-12-05)

From 2026-12-05 on, new memory logic is written in the memory packages (`keiko-memory-capture`,
`-vault`, `-retrieval`, `-governance`, `-consolidation`) or in the server's memory modules
(`packages/keiko-server/src/memory-*.ts`), behind ports. The chat path (`chat-handlers.ts`,
`grounded-qa.ts`) calls these modules and decides nothing about memory itself: no new extraction,
admission, ranking, budget or storage rule is added there.

The reason is the possible separation of MemoriaViva from Keiko as a service of its own (#4637).
The domain packages already depend only on the contracts and the security layer; the composition in
the server is what a separation would have to move, and every rule added to the chat path makes that
move more expensive.

The rule governs new work. It does not order the existing memory code in the chat path to be moved;
a change that touches such code may move it, and should when that is cheap.

## One Memory switch, no per-run Memory control (2026-12-14)

The Coding Workbench shows no per-run Memory control. The global Memory switch is the one control a
person uses to stop recall and learning; it is checked again at every send boundary, so switching it
off takes effect for the next message a running task sends. The server keeps the per-run
`projectMemory` selection and its enforcement: a run's start selection is frozen, a Retry restates
it and may not widen it, and a scheduled wake resumes without memory. Code kept only to show a
per-run control again is removed, not retained. A private window mode for Chat and the Coding
Workbench, in which Memory neither reads nor learns, may later reuse the per-run selection
(ADR-0146 D4e).

## Red only for real errors (2026-12-18)

Keiko's colours follow a car's lights: green means it works or may go, amber means attention or a
to-do, and red means a real error: something failed, data is lost or at risk, or security is at
risk. A blocked step is not an error. A setup, configuration or usage state (no model active, a
model that cannot use tools, no folder chosen, an entry Keiko cannot use) is a calm hint that says
why something does not work yet and what to do; it is never red and never a coloured block. Only the
error level tints its card; warning, hint, info and success are neutral cards whose icon carries the
level. The design system's [`messages.html`](../design-system/messages.html#mapping) and the
severity map in `design-system/components.css` define the shared state-to-level guidance. Product
surfaces should follow that guidance; centralizing the state-to-level implementation across every
surface remains tracked in #4867. No component picks a colour on its own. There are two named exceptions. The model speed
gauge in the composer (see the slow-gateways decision) is a reading on a scale, where red means slow.
A removed line in a diff is a quiet red, as people know it from every diff, and always carries its
minus sign.

## Memory is off until a person allows it (2026-12-17)

An installation without a stored **Allow memory** decision runs without MemoriaViva on every surface:
Chat, Coding Workbench, workflows and voice. This includes installations updated from 1.5.15, whose
Coding runs read project memory without asking. Switching **Allow memory** on in the MemoriaViva
window is the one decision that opens it; Chat keeps its additional per-chat opt-in. Stored memories
are kept while memory is off. The server decides this once, in `memory-enablement.ts`.

Since 1.5.18 the interface offers no way to switch memory on. While it is off, no MemoriaViva entry
point is shown: not the rail button, the Chat controls or the command. The server route stays for
tests and labs. Since 1.5.19 MemoriaViva is one of the hidden surfaces below, so no entry point is
shown even where memory is on, and no path uses memory, because nobody could see it working or
switch it off: `isMemoriaVivaOffered()` in `keiko-contracts` hides MemoriaViva in the interface and,
without an operator value, switches the server's memory off, which every recall and learning path
reads (Chat, Coding runs and their retries, workflows, the editor's coding context, the voice recap
and the learning backlog). Stored memory stays; labs set `KEIKO_MEMORY=on`.

## MemoriaViva, Prompt Enhancer, Quality Intelligence and Figma Snapshot are hidden (2026-12-18)

Since 1.5.19 the interface offers no way into MemoriaViva (its window, the Chat memory controls and
a Coding Workbench run's memories), the Prompt Enhancer, Quality Intelligence (hub and run cards) or
Figma Snapshot (manager and the Figma View, JSON and image source windows), and the gateway setup
shows no Figma access token field. The features themselves stay: their server routes,
packages and window code are unchanged, and Markdown skill authoring keeps using the Prompt
Enhancer engine. A restored or synced layout drops their windows. `INTERFACE_HIDDEN_WINDOW_TYPES` in
`keiko-ui` (`windows/interfaceOffer.ts`) is the one list every entry path reads: the left rail, the
command palette, the workspace's `add` and `toggleTool`, layout restoration and the workspace
clipboard. Each surface is re-decided before 2.0 and offered again only after it is verified (#4846).

## A ceiling that only the host moved needs no separate decision (2026-12-18)

When a performance ceiling fails while the code is not slower, a paired baseline of the previous
release and the head on the same quiet host settles the change under the standing release mandate
(#4852). The conditions, how the new ceiling is derived and what the pull request records are in
[the performance evidence runbook](qa/perf-evidence.md). A head with a worse median or tail stays a
regression to profile.

## Releases follow a written policy, and the version is derived (2026-12-18)

From 1.6.0, the release after 1.5.19, Keiko follows strict Semantic Versioning, a weekly release
train from `dev` and written release criteria, and every release has a curated, user-facing
changelog entry in `CHANGELOG.md` that the GitHub Release shares. Nobody chooses a version number:
it follows from the Conventional Commits titles since the last release tag, so any maintainer or
agent can cut a release. The rules are in [the release policy](release/release-policy.md) and
AGENTS.md §11 (#4871).

## Keiko answers in the language of the question (2026-12-17)

Chat answers in the language of the person's question; before, the Chat prompt asked for German. An
explicit request for another language still wins, and code, names, commands and quoted source text
stay as they are. One sentence, `ANSWER_LANGUAGE_RULE` in `keiko-contracts`
(`runtime/answer-language`), carries the rule for plain Chat, connected files, Knowledge Pods and
Chat tools. The interface language decides nothing about an answer; it still sets the language of a
GitHub review draft that has no template (#4789, ADR-0107 D4).

## Existing memory proposals remain deletable (2026-12-05)

Existing proposals in private, project, workspace, workflow and global scopes keep their
original records and status on upgrade. The MemoriaViva window groups them as “Not used,” labels
each scope in plain words and offers deletion as their only action. Confirming “Delete everything”
includes the whole group. The recall path uses accepted records. The review queue and proposal
acceptance routes are retired. Saying a fact again can create a separate private memory through
normal capture. Accepted non-private records belong to the project-memory work in #4217–#4219.
See the [disposition on #4214](https://github.com/oscharko-dev/Keiko/issues/4214#issuecomment-7440854320).

## Keiko waits for slow gateways and MCP servers (2026-12-12)

At peak hours a customer's model gateway (often LiteLLM in front of a shared deployment) answers
anywhere between very fast and extremely slow. Keiko stays attached and keeps waiting while the
connection is alive; slowness alone never ends a Chat turn, a Coding run or a tool call.

- **Chat and Coding use the outage window.** Retryable gateway answers (429, 500, 502, 503, 504, 529, a
  reset before any content) are retried with jittered backoff that honours `Retry-After`, for up to the
  outage window, in streamed and buffered Chat turns, regenerations and knowledge-grounded answers as
  in Coding runs. A grounded answer's two-call synthesis ceiling counts logical synthesis attempts:
  the gateway names each retry of an attempt that failed before content, and that retry stays inside
  the attempt it retries (its usage is still reported, and the spend ceiling still bounds it). A provider error is a
  model refusal only for a client-side rejection (4xx other than 408 and 429): a 5xx whose body says
  "connection refused" stays a retryable server failure. A stream is never replayed after content reached the person,
  and non-retryable errors (for example 400) fail at once. The person can always cancel.
- **Silence bounds protect, they do not ration.** A stream may stay silent for 15 minutes between
  tokens before Keiko calls it hung. MCP calls through Keiko's client wait 15 minutes of silence
  (progress notifications reset it) up to 30 minutes in total (plus an hour for a person to confirm
  a write the server asks about); connecting and the first tool listing together wait 120 s, a later
  listing 60 s. OpenCode's MCP start bound (150 s, above Keiko's own connect bound) and tool-listing
  bound (120 s) are set through its public `mcp.timeout` config, never by patching OpenCode. One slow
  MCP server never holds back another: a Chat turn admits the servers that connected within 30 s,
  and a Workbench run's first turn is accepted at once while its prompt waits, read through
  OpenCode's public MCP status, for the selected servers still starting, bounded only by OpenCode's
  own start and listing bounds; the Workbench says calmly how many servers it waits for, and Stop
  ends the wait without sending the prompt.
- **Calm status, no alarm.** After ten seconds without an answer the Chat says the model is answering
  slowly and Keiko keeps waiting, with the time waited; while the gateway is overloaded it says at
  once that Keiko keeps trying. A tool call that takes longer than three seconds is named on the
  waiting row with its time; the Workbench shows each running tool's time on its row.
- **Speed indicator.** While the model streams, a small pill beside the Chat answer and below the
  Workbench run shows the rolling rate in tokens per second (estimated as four characters per token,
  eased, with hysteresis so it never flickers) with its level as a word, and on hover and as its
  accessible name the time to the first token. Green from 20 tok/s, yellow between, red below 5 tok/s by default;
  an installation sets other thresholds with `KEIKO_MODEL_SPEED_FAST_TOKENS_PER_SECOND` and
  `KEIKO_MODEL_SPEED_SLOW_TOKENS_PER_SECOND` (served on `/api/health` as `modelSpeed`; an invalid
  pair falls back to the defaults and is reported once in the Activity Log). Each model step is
  measured on its own, from the request or the tool result it follows; the rate holds still while
  the text pauses, and the pill hides after four quiet seconds, so a tool call or a thinking pause
  never reads as a slow model. Slow MCP servers are shown on their tool call, never in this
  indicator. In Chat the rate follows the model's own output, not the published text: the gateway
  counts the characters the provider streams (answer, reasoning, tool-call arguments) before
  redaction holds a paragraph back, and the turn's stream carries those counts per model step as
  `model-progress` frames (counts only, at most twice a second), so one long paragraph or a tool
  round that publishes only at its end still shows the model's speed.
- **The speed indicator lives in the composer (2026-12-18).** It replaces the pill beside the Chat
  answer and below the Workbench run and becomes a permanent, quiet gauge
  directly right of the model chip in the Chat and Coding Workbench composer: a dial whose needle and
  fill show the level in green, amber or red, grey at rest. Hover or keyboard focus opens the
  details (level, estimated rate with unit, the measured step's time to the first text, bounds; at
  rest the last answer's rate in that window, kept in memory only); it never blinks, pulses or opens
  by itself, and the rate is not printed in the bar. Spec:
  [`components.html#speed`](../design-system/components.html#speed). This is the one place red
  stands for "slow" rather than an error, because it is a reading on a scale, not a message.

## Keiko never works in its own folders (2026-12-18)

No surface (Coding Workbench, Chat, Files, Git, tools, defaults, restore) uses Keiko's own program
folder, an installation payload, its runtime state directory (`KEIKO_STATE_DIR`, else `<launch
folder>/.keiko`), its UI data folder (`KEIKO_UI_DATA_DIR`, else `~/.keiko`), the folder of the UI
database (`--ui-db`; not when it is the home folder or holds it) or a configured
`KEIKO_MEMORY_DIR` as a workspace root or write target, nor any folder that lies inside one or holds
one. The one exception is a folder that holds Keiko's data only inside a `.keiko` folder (the
default of `keiko start` in a project or in a package of a larger repository): the folder stays
usable, and `.keiko` stays closed to Keiko's tools through the sensitive-path deny list on every
OS, and to native commands through the macOS sandbox profile, which denies every existing data
folder.
One predicate (`installationDenialCause`, closed reason `keiko-data-folder`) decides it for every
path (#4847, ADR-0121 D9).

- A launch folder that holds Keiko's data is not seeded as a default project: Keiko starts without
  one, and the Coding Workbench asks the person to choose a repository, which may be that folder.
- A new repository may still be cloned beside Keiko's data (for example into a folder of the home
  folder); only a clone parent inside a data folder is refused.
- A first start without a model or repository shows calm setup hints with direct actions; red stays
  for real failures (#4848).

## Keiko uses only a state folder it can vouch for (2026-12-25)

A `.keiko` folder can arrive with a cloned repository or an unpacked archive. A command takes the start folder's `.keiko` as its state folder only
when this computer's profile lists it, when Keiko made it itself before the command ran, when it lies in the
home or desktop-shortcut folder, or when the person says so (a question on a terminal, or
`--trust-folder`). Without a terminal the command stops and the folder is neither read nor changed.
A linked `.keiko` is refused. A folder named with `--state-dir` or `KEIKO_STATE_DIR` is the person's
choice (ADR-0024, 2026-12-25).

## A person pushes from the Git window without a run (2026-12-24)

A person can push their own commits and open a pull request from the Git window without a Coding
Workbench run, after one confirmation, as they already commit there. The confirmation names
repository, server, branch and number of commits, and it holds for exactly that push. There is no
force push, and protected and default branches stay refused, with the offer to create a branch.
Keiko checks protected names and the default branch recorded for the remote in the checkout.
Every refusal says in plain words what to do next. It is the same on github.com and on a company's
own GitHub server; any other Git server can receive a push, a pull request needs GitHub.
`KEIKO_GIT_PUSH=off` lets an administrator forbid sending for the Git window, Chat and the Workbench
alike. ADR-0085 D7 and ADR-0086 D14 are the architectural record.

## Native Windows Workbench tasks run as on macOS, without the sandbox (2026-12-28)

A native Windows Workbench task always starts as a plain process with the signed-in user's Windows
rights. Modes, tools and approval rules are the same as on macOS. The person is informed once per
installation and is not asked to choose. The hard denials of Keiko's own file tools stay in force;
the model's shell commands have no path boundary of their own. ADR-0043 D21 (1.26) is the
architectural record.
