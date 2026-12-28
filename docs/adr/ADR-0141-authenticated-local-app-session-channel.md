# ADR-0141: Authenticated local app-session channel for human UI routes

## Status

Accepted (Issue #2477, Epic #2473 Wave 1, 2026-07-18). This decision governs a trust boundary; the
mandatory human security review required before implementation — the repository rule for trust
boundaries and the epic board exception `Human Review Required: Yes` — was performed and is recorded
on the implementing pull request. The W1.5 finalization section below records the decisions this
ADR explicitly deferred to route enforcement (Issue #2478).

## Context

ADR-0137 D4 declared that content-bearing live prompt, response, diff, and diagnostic events are
"transient, bounded, and access-controlled," and Epic #2473's architecture invariants require that
user-visible content (transcript, plan, diffs) travel only over a separately authenticated session
channel. Neither defined the access-control mechanism. This ADR defines it.

Today the coding-runtime routes are gated by four checks composed in the BFF: loopback-authority
host validation (`isAllowedHost`), same-origin loopback `Origin` validation, a CSRF header envelope
on state-changing requests, and per-run `runId` existence. These are necessary and remain in force,
but they are **routing facts, not read authority**. On a shared local machine every same-user
process satisfies loopback, can send the constant CSRF header, can present a same-origin `Origin`,
and — once it observes or guesses a `runId` — can read whatever a content-bearing route serves. An
arbitrary local process must not be able to read prompts, model output, plan, or tool activity. The
#2374/#2377 security audit recorded this as the highest-severity open prerequisite for any
transcript surface; no corrective code exists on `dev`. This ADR carries that threat model verbatim
rather than re-deriving it.

**Threat model (carried verbatim from #2377, Epic #2473 Annex B ledger row B.1):**

> Content-bearing routes need a real local session-auth boundary. Threat model carried verbatim:
> loopback/Origin/CSRF/runIds are routing facts, not read authority; no bearer in
> URLs/storage/logs/evidence; pairing via launcher/OS authority; rotation/revocation/restart expiry;
> deterministic fake approval port for CI; ADR + human security review before implementation;
> unauthenticated routes permanently content-free.

The adversary is a **same-user local process** on the loopback interface — not a remote attacker and
not a different OS user. It can open sockets to the BFF, replay the static routing facts, and
enumerate `runId` values. It cannot, by assumption, read another process's private OS-owned launcher
state or an HttpOnly cookie held by the authorized browser. The boundary must distinguish the
authorized Keiko browser session, paired through the trusted launcher that started the server, from
any other local process that merely reaches the loopback port.

**Scope of the guarantee.** The app session governs the human BFF surfaces, including Files,
Chat, Coding Workbench, integrations, and both voice WebSocket upgrades. Direct filesystem
access remains governed by the operating system and the run's own confinement. The server
continues to emit body-free audit evidence.

## Scope

**In scope (this ADR and its implementing issue #2477).**

- The threat model and the invariant that loopback/Origin/CSRF/`runId` are routing facts only.
- A server-private **session pairing port**: the authority seam that decides whether a pairing
  request proves the trusted local app session, bound to a trusted launcher/OS authority.
- A **server-side session registry** with issuance, verification, rotation, revocation, restart
  expiry, inactivity expiry, and absolute expiry.
- The **authenticated channel primitive**: an authenticated fetch/snapshot read plus an
  authenticated fetch-streamed read, distinct from the content-free EventSource union,
  serving a bounded content payload only to a valid session.
- A **deterministic fake pairing port for CI**, structurally unreachable from production
  composition.
- A **canary test suite** proving no session bearer material reaches any sink, and an executable
  journey proving the boundary end to end.

**Out of scope (owned elsewhere; this ADR must not implement them).**

- Enforcing session authentication on the existing content-bearing routes and migrating the
  runtime-question reads onto the channel — Wave 1 W1.5 (#2478).
- The transcript/plan/tool-activity/diff projections and their UI plumbing — W1.6–W1.9.
- A durable, encrypted Code resume store — Wave 3.
- The generic `/api/git/*` posture for managed worktrees — W1.9.

## Decision

### D1 — Loopback, Origin, CSRF, and `runId` are routing facts, never read authority

The four existing checks remain mandatory transport hygiene and continue to gate every route. This
ADR adds an authority layer above them; it does not replace, relax, or re-weight them. No count of
routing facts, and no knowledge of a `runId`, ever authorizes a content read. A request that
satisfies all four but carries no valid session is treated exactly as an unpaired stranger.

CLI startup health is instance/readiness evidence and never read authority. The health route may
project the exact validated, non-credential launch identity from its server dependency environment.
The shared leaf grammar is also used by CLI state and argument parsing. A fresh CLI start requires
the selected launch identity, installed version, live owned child and a final monotonic deadline
check. The existing startup grant bounds the whole HTTP request, including a trickling body;
individual socket activity does not renew it. CLI duration parsing refuses non-finite or unsafe
millisecond budgets instead of admitting an unbounded or rounded grant; representable positive
durations keep their existing semantics. A tracked modern launch is rechecked after the probe
against the current canonical PID tuple, liveness and process identity before it is retained as
healthy, including headless starts. Mismatch or uncertainty preserves tracking and refuses.
Version-only legacy inspection remains a compatibility path and does not establish native
generation ownership or app-session authority.

An explicitly validated `ui --launch-id` selection is retained in the effective server environment,
including health, browser handoff and shutdown polling; a stale ambient identity cannot substitute
for that selection. The existing Activity Log records the CLI decision with closed phase/outcome
and launch-bound Boolean fields under the process-startup failure class, without the identity,
PID, request URL, pairing secret or health body.

### D2 — Human BFF routes require a live app session

A server-issued **app session** authorizes human BFF requests. Pairing is approved by a server-private `SessionPairingPort`. The port's production implementation
is bound to a trusted launcher/OS authority: it approves only a fresh, single-use, process-bound
attestation that an arbitrary local process cannot forge because it does not hold the launcher's
process-scoped pairing secret. The port is injected into production composition through the same
"injected production ports, never a fallback consumer" seam that ADR-0137/#2377 established for the
runtime start-confirmation plane. **Absence of the port is an intentional fail-closed production
posture:** without launcher attestation or an existing explicitly remembered browser approval,
an unauthenticated caller cannot establish authority. The launcher-to-browser attestation is
single use.

Every API route carries its authority in the BFF route table. A route table is human by
declaration (`humanRouteTable`): an entry needs a paired session unless it names `runtime` (a run
capability) or `public` (the health probe and the app-session bootstrap) itself, and the
dispatcher refuses any route without an authority. The dispatcher checks the matched
human route before invoking its handler. Both voice upgrades use the same check before accepting
a WebSocket. The check observes the session without renewing inactivity. An HTTP refusal returns
a constant `401 BROWSER_SESSION_REQUIRED`, independent of the requested object, marked
`preBodySessionDenied` because no handler ran and no body was read; only Coding Start replays on
that marker, once, after repairing the session. The Activity Log records the request correlation,
route template, and a closed refusal reason. A browser whose first pairing failed has no session
for the protected diagnostic ingest; it reports one closed failure kind through the public,
per-minute-capped `/api/coding-workbench/app-session/pairing-failure` route under the pairing's own
correlation id, which grants nothing. The `keiko task-workspace` report and recovery commands run
in the operator's shell, not a browser: a launched UI publishes a random operator capability in an
owner-only file in its state directory (which native runs cannot read), the CLI presents it in the
`x-keiko-operator-capability` header, and the ingress admits it on exactly those five routes,
recording `bff.route-authority.operator-capability`; every other human route still needs a paired
browser. Streams and voice sockets stay bound to the admitting session
and end within a second of its sign-out, revocation or expiry; a successful Files save renews the
inactivity deadline, passive reads never do.

The runtime routes also have their own loopback listener. The composition root reserves a second
loopback port before it composes the handler dependencies and names it in `KEIKO_RUNTIME_PORT`;
the runtime activation builds the gateway, tool facade, repository relay and MCP relay origins
from that port only. The listener serves the routes whose authority is `runtime` and answers 404
for everything else, the shell, the health probe and the app-session bootstrap included. The
macOS native profile names the ports that serve the human routes (the BFF's own and, in the dev
lane, the runner's public proxy) with a plain deny in every mode. At Full access the network is
inherited, no explicit allow competes with that deny, and the kernel refuses the connection.
Below Full access the profile must allow loopback, and Seatbelt resolves a loopback allow against
a port deny nondeterministically, whether the deny follows the allow or is carved into it
(ADR-0137); there the boundary is the human routes' own refusal: without a paired browser session
the ingress answers 401 before any handler runs. The macOS qualification runs a shell against the
real BFF in all three modes and requires the kernel refusal at Full access and the kernel refusal
or that 401 below it. Moving the human routes off the TCP port a restricted run can reach (a
Unix-domain socket or a host the profile can deny) is follow-up hardening.
On Windows the supervisor relays a run only to the port the run's open names, which is this one.
A run therefore reaches no human or public route, whatever a route's classification says.

The BFF's own server-side Editor agent client (the Editor producer turn and the OpenCode Editor
bridge) reaches four human Editor routes over loopback without a browser: agent sessions,
snapshot, actions and verification agent runs. It presents a per-process dispatch credential that
the BFF draws at start and keeps only in memory, never in an environment, file, argument or log.
The check compares it in constant time and accepts it on those four routes only; every other human
route still requires a paired session, and an Authorization header is refused on all of them.

The gateway, tool facade, repository relay, and MCP relay continue to verify their own run-bound
credentials. The browser's session travels only on browser route scopes. Health, static assets,
and the pairing and recovery exchanges remain available before pairing. The bootstrap exchanges
use their own proof checks before issuing or changing a session. The development launcher reads
closed runtime availability from health before it opens the browser.

Expired single-use request IDs may be pruned only without restoring their authority after a
clock correction. The existing pairing port retains its highest finite observed wall time and
refuses new attestations while time is invalid or behind that observation. Equal or increasing
time preserves the inclusive freshness boundaries and bounded replay cache. After a forward jump
is corrected, new pairing remains unavailable until time catches up; existing sessions retain
their own lifetime policy. Refusals use the same content-free acknowledgement and existing
count-only denial aggregate, without exposing the clock or claim. This does not extend grants,
renew cookies, or make a replay valid.

The local-session restore route only confirms an existing valid bearer and refreshes its exact
scoped cookie projections. Their browser Max-Age is bounded by the verified registry lifetime
remaining on its own clock and the existing cookie lifetime ceiling. The registered confirmation
records the actual Max-Age and projection count, without bearer material. Less than one full second
of remaining lifetime cannot repair a cookie: the route returns its content-free acknowledgement
without cookie headers or a confirmed event. The projection count comes from the serializer's active
path inventory, excluding retired-cookie deletions. It neither mints a session
nor extends the server-owned absolute lifetime. This repairs
missing projections after an upgrade, including the authenticated support-report route. Composing a launcher
pairing port is never itself client attestation: an absent, forged, revoked or expired cookie cannot
mint a new session. The launcher fragment is redeemed only by the existing single-use `/pair`
endpoint. Valid-cookie reloads remain automatic and do not widen authority.

The active inventory includes the `/api/atlassian-connectors/chat-write-approval` projection for
ordinary Chat Jira review observation and decisions (#4288). A cookie Path matches by prefix, and
the approval id is the last segment of the route, so the Chat review routes (`GET` and `POST`
`/api/atlassian-connectors/chat-write-approval/:approvalId`) own their own prefix, and the Chat
review projection never reaches the generic connector approval routes under
`/api/atlassian-connectors/action-approvals`. Amended 2026-12-11 (#4673): those generic routes are
human routes like every other browser route, so they receive only their own
`/api/atlassian-connectors/action-approvals` projection and are admitted solely by the paired
browser ingress; a runtime or unpaired caller can never approve a connector action. No generic
approval handler consults the session beyond that ingress, and no generic route reads or decides a
Chat review. The route table and the mounted routes, not a convention, prove this
(`chatWriteApprovalCookieScope.test.ts`, `chatWriteApprovalRoutes.test.ts`). The projection carries the same existing HttpOnly,
SameSite=Strict bearer, and sign-out clears it through the same inventory. A retained pending review
checks its live sessions, exact action and original expiry before a claim and before
dispatch. An observed review may keep its bounded worker across page reload; the worker's timers are
unreferenced and released on Stop, expiry and session end. Explicit Stop of a turn awaiting the
human's decision targets that canonical turn through the authenticated `/api/desktop/chat/cancel`
endpoint, which answers every authenticated caller with HTTP 200 and `cancelled` (true only for a
running worker the caller may steer, see below) and keeps a 404 for a missing session; any other in-flight send stops
at once by aborting its transport. The restore route supplies the projection to existing valid
sessions after an upgrade.

#### Simple local browser connection (owner decision, 2026-11-04)

The normal launcher still opens an authenticated browser automatically. An unpaired desktop offers
one **Connect browser** action instead of a comparison-code dialog. Its content-free POST asks the
running trusted launcher to open Keiko in the matching installed browser. The launcher creates the
existing fresh, single-use attestation and delivers it **only to the native OS browser opener** in
the existing fragment flow. The requester receives a closed outcome, never an attestation, cookie,
redirect, public-key approval, or content. It remains unauthenticated until that browser independently
redeems the attestation. Other tabs in the same browser profile then observe the verified cookie.
After a server restart the same action reconnects; `dev:start` can also request this handoff from an
already running server without restarting it or recovering its private secret.

**Restart behaviour (owner-delegated decision, #4370).** A server restart ends every launcher-paired
session by design, because the registry holds no durable bearer (D5); nothing is added to what the
server keeps across a restart, and no trust boundary changes. A browser the person explicitly
remembered continues after the restart without a manual step: the existing remembered-browser
renewal (below) runs after the next refused repair. Every other browser reconnects through the
**Connect browser** button. During the Windows hold described under **No new pairing**, the person
tries again after the hold ends. When a tab finds its session gone, it compares the random server
instance identity that `GET /api/health`
reports (`instanceId`, regenerated at every process start, not a credential) with the one it
remembered in its own tab storage while it was connected. Only a different identity makes the page
say, in plain words and without error styling, that Keiko was restarted, to select Connect and retry
after any interrupted-run hold, that Chats are kept and unsent text stays in its window, and that a browser
remembered under Settings → Security → Browser approvals reconnects on its own. While the session is
valid the page keeps the remembered identity current (on every active read and every thirty seconds),
so a restart the session survived is not blamed for a later, unrelated loss. An absent, unreadable or
malformed identity makes no restart claim and the ordinary wording shows. A check of the session that
fails because Keiko is away is repeated every five seconds until the server answers, so the notice
offers the Connect control by itself once Keiko is back. An open page reports the outage once, however
often its window is focused and also while Settings reads the same list. The header's
notice is the only one: the refused reads of the windows behind it print neither the server's sentence nor the
`BROWSER_SESSION_REQUIRED` code, and a window the person asked to act says in one calm line that it
waits for the connection (design-system `flows.html#auth`). A Chat composer holding unsent text
says that line once, under the input, in place of its draft save notice. The notice offers no way to
remember a browser: remembering stays the explicit two-sided approval below.

A mutation refused with HTTP 401, or HTTP 403 carrying `DENIED`, `FORBIDDEN` or `UNAUTHORIZED`,
requests a fresh browser-session inspection through the existing notification port. For a 404,
`NOT_FOUND` triggers inspection only on the session-concealing skill-library, Chat skill-selection,
private-draft and run-control routes; per-run Coding runtime mutations use
`CODING_RUNTIME_RUN_NOT_FOUND`. An ordinary missing Chat or Pod does not invalidate the held session
inspection. A 404 alone never proves missing session authority or a missing resource.

The sign-in announces its new session to the reading windows. The notice and the read recovery, which
find the same session active afterwards, announce it only when nothing was announced in between: for
the notice since its last read that found no session or got no answer, for the recovery since its
last refused attempt or the return it follows. A second announcement would make every window read
again and hold back its controls while a person already uses them.

Requests join one inspection notification in flight and publish at most once every five seconds,
including its diagnostic. The banner follows a fresh authoritative inventory read. The original
refusal is preserved and no mutation is replayed. Follow-up GET/HEAD reads never publish another
notification, so an unpaired skill or draft read cannot cause a refresh loop. The core API transport
uses this notification for the closed trigger set above, including `403 DENIED`; the shared satellite
HTTP transport instead keeps `403 DENIED` on its existing bounded session-confirmation and read-only
repair/replay path. Diagnostic delivery opts out of both mechanisms and counts its own refusals
without recursively reporting them through the failing transport.

The destination is an exact HTTP loopback origin on the server-owned public UI port; no supplied
URL, path, executable, principal or additional arguments are admitted. Browser selection uses a
closed target list and fixed native application identifiers/commands with no shell. Calls are
serialized and limited to one per ten seconds per server graph, and every native launch is bounded.
A Linux browser has five seconds to start. The macOS opener has twenty seconds, and so has the one
further attempt with the page when that opener failed. On Windows the bound is five seconds and applies to the launch itself (`Start-Process`), counted from the
first statement of the fixed opener program and enforced inside it (under PowerShell script rules only the outer bound below exists); the inbox PowerShell host that
runs the program has a separate start allowance of sixty seconds, so the server waits at most
sixty-five seconds for the opener (amended 2026-11-13, #4358, ADR-0182 D6: a host that needed
longer than five seconds to start was otherwise ended before it could launch anything). The
destination and target-list guards above are unchanged. Child processes receive only desktop
environment fields. Native errors and proof-bearing
arguments never enter responses or logs; the Activity Log records the closed handoff outcome.
A local HTTP client can at most cause a bounded browser window to open: it cannot obtain that
browser's proof or read authority. Missing launcher configuration, unsupported browser, opener
failure and blocked profile delivery leave protected APIs closed and present a retry. Private or
nondefault browser profiles may require reopening Keiko through their normal launcher profile.

The older explicit cross-browser approval protocol below remains available to its existing
management/renewal consumers, but the ordinary desktop entry point does not invoke it. Remembering
is still opt-in; this change does not silently persist browser keys or extend any session lifetime.

#### Explicit browser approval (#4043)

The same channel and session registry support approval of another browser by an already approved
local session. The requester supplies only a public P-256 point and an explicit optional remember
choice. A bounded five-minute request carries a random identifier and an eight-digit comparison
code. The human compares that code in the requesting browser and in the authenticated approval
surface. Merely knowing the request identifier or comparison code cannot issue a session: completion
also proves possession of the exact approved private key. This protocol grants no fallback bearer, browser-supplied principal, or task/autonomy authority.
The separate native-open request above is content-free and cannot approve a posted key.

Completion and remembered renewal use distinct, single-use challenges valid for at most sixty
seconds. Domain-separated signed bytes bind the installation, current server instance, exact
scheme/host/port origin, purpose, subject, random challenge identity and nonce, and issuance/expiry.
The server accepts only canonical public coordinates and IEEE-P1363 ECDSA-SHA256 signatures.
Consuming a challenge removes it before verification; replay, malformed input, a different origin,
an expired request, and restart-invalidated challenges cannot mint a session. Pending requests are
bounded to 32 together with retained completed-session metadata, and challenges to 64; a new challenge replaces the previous challenge for that subject
and purpose. JSON uses the existing bounded pairing reader and all existing Host/Origin/CSRF and
content guards remain mandatory. These new POST routes additionally require the exact transport
origin, rather than the routing URL's placeholder authority.

Remembering requires an explicit choice from both requester and approver. The existing private UI
SQLite store owns schema V45: a stable random installation identity and monotone observed-time
floor, plus at most 32 approved public keys with their exact origin, immutable approval/expiry times
and last successful use. No private key, cookie, signature, challenge or reusable bearer is stored
there. Expiry is at most thirty days after human approval and never slides on use. A full inventory
refuses another remembered grant instead of evicting a valid one. A persisted observation floor
prevents an already observed expiry from becoming usable after restart and clock rollback; invalid
or backwards time refuses approval operations until the existing floor is reached.

Remembered renewal requires a fresh challenge and a current unrevoked public approval. It issues
ordinary process-memory sessions through the existing registry, with validity capped by both the
usual session lifetime and the original approval deadline. Rotation, cookie repair and active
operation protection cannot extend that deadline. Operation release irreversibly removes an
approval-expired session even when release is its first expiry observer. Revocation synchronously
removes the durable approval, pending completion state and every associated live session through
the same registry. Within the single BFF owner, verification, store mutation and mint/revocation
contain no asynchronous gap. A lost completion response can rotate its existing session with a
fresh proof during the original request window; it cannot mint again after revocation or eviction.
While that browser has an active operation, the registry atomically defers this completion retry
without replacing its secret. A later fresh proof can complete after the operation releases.

Management distinguishes remembered and session-only approvals explicitly. Approved session-only
decisions are manageable during their original request window. After successful completion, their
existing bounded request metadata remains only while the original grant and exact registry session
are valid; no transient approval is persisted. The registry's owner-only lookup is non-touching:
management polling cannot renew another browser's inactivity. Rotation keeps the same manageable
session identity. Idle/absolute expiry, revocation or eviction retires its metadata and releases
capacity, including before the request window ends. A window's renewal grant (amendment below) is
not tied to a session's lifetime: it outlives idle and absolute expiry and eviction, and stays listed
until the grant ends or is revoked. Both completion challenge issuance and proof
still enforce the original five-minute request deadline even while live metadata remains visible.
Revocation acknowledges an actual durable row, approved decision or associated session removal,
and retires only matching completion/renewal challenges. The existing approval Activity Log records
pending-request, session-only and remembered counts without identities, public points or bearers.

The browser keeps a session-only private key in its mounted request controller and remembers an
explicitly approved, nonextractable private CryptoKey only in origin-scoped IndexedDB. The legacy approval controller starts an explicit request; Settings → Security owns comparison, session-only or remembered
approval, expiry, last-use display and revocation. Remembering defaults off, requires both human
choices, and is reported successful only after the IndexedDB transaction commits. Request success
alone is insufficient; abort, blocked storage and quota failure retain an honest unconfirmed result
without raw-key fallback. Cancelling a controller aborts its wait and prevents late UI publication;
it does not undo a decision already accepted by the server.

A remembered request commits an opaque persistence intent in that same object store before it is
dispatched. Saving a key checks that exact intent and writes the active key in one readwrite
transaction. Local forgetting deletes the key and intent atomically, so a delayed completion or a
superseded request cannot recreate forgotten persistence. Failed preparation leaves ordinary
approved access usable but cannot claim remembered storage. Existing saved-key records remain
load-compatible; no additional database, private-key export or server authority is introduced.

Fresh protected management inspection verifies access after proof. A lost proof response may leave
an already usable cookie; a later retry first inspects that session without extending the original
completion deadline or minting another grant. Lost approval metadata cannot establish remembered
persistence. Browser wall-clock precision does not decide whether a challenge is current: canonical
relative lifetime and authority bindings are checked locally, while the server owns expiry and
single use.

The complete Chrome/Safari/Firefox restart, profile and SSD journeys remain qualification
requirements; server or browser storage controls alone do not establish their acceptance. New
remembered state is additive, private and tied to the existing installation,
not to its directory path; moving protected state does not grant trust to unrelated installations
or OS users. No release version is assigned by this implementation checkpoint.

Origin identity is not OS application identity. Existing cookies are not isolated by TCP port;
neither nonextractability nor IndexedDB protects against hostile script in the same origin,
including a local server that takes over that origin while Keiko is stopped. Current CSP and
transport guards remain in force. This design does not promise protection from same-origin code,
privileged OS clock/state tampering, or restoration of a revoked database from an old backup.

### D3 — The app-session channel retains its own content contract

Content is served over a new authenticated channel: an authenticated snapshot read and an
authenticated fetch-streamed read that require a valid session cookie. The existing status and
`EventSource` routes (`/status`, `/readiness`, `/runs/:runId`, `/runs/:runId/events`) and their
`CodingWorkbenchRuntimeSseEvent` union stay **permanently content-free** and are not widened by one
field. Same-origin `EventSource` sends the paired cookie on the status stream. Content-bearing
channel reads use credentialed `fetch`. The channel payload reuses
the runtime-question bounding discipline — bounded, non-empty text with a strict aggregate UTF-8
budget — validated by the server-owned channel contract before it crosses the wire.

### D4 — Session material lives only in an HttpOnly, host- and path-scoped cookie

The session is presented to the browser as a single cookie: `HttpOnly`, `SameSite=Strict`,
path-scoped to browser API families, `Secure` whenever the scheme is HTTPS (loopback HTTP is a
browser-designated secure context). The cookie value is the only bearer, and it never appears in a
URL, query string, cursor, command line, `localStorage`, `sessionStorage`, the Cache API, a log, an
evidence record, an analytics event, or a crash report. `HttpOnly` keeps it unreadable by page
script, so it is not extractable browser storage. The server stores only a salted hash of the
session secret, never the secret; verification is constant-time (`crypto.timingSafeEqual`). Every
diagnostic routes through the existing redactor and correlation-id sink; a session secret only ever
appears hashed.

### D5 — Sessions are process-scoped and fail closed on restart, rotation, revocation, and expiry

The session registry is in process memory and holds no durable bearer material, so a server restart
invalidates every prior session by construction (restart expiry). That is deliberate and unchanged (#4370): a restart ends launcher-paired sessions, and only a
browser the person explicitly remembered continues, through the existing public-key renewal. A session additionally expires on
explicit revocation (launcher revocation or sign-out), or when its inactivity or absolute lifetime
limit is reached; rotation issues a fresh secret and invalidates the prior one. In every one
of these cases the prior cookie immediately loses authority. There is exactly one
authority per BFF process; this composes with, and does not duplicate, the single-active-run model
of ADR-0137.

Idle and absolute lifetimes use half-open intervals: equality at the deadline is expired. Every
expiry observation removes the invalid record before denial; a later clock correction cannot
revive it. Active operations protect only inactivity, including their final release, and never
postpone an absolute or approval deadline.

Approval expiry is coordinated through these same owners in both directions. A valid time
observation by browser approval asks the existing registry to retire all approval-bound sessions
whose original grant deadline has been reached. Registry inspection, direct rotation, operation
release, cookie repair's final clock read and capacity sweeping use that same bounded retirement
when they observe an expired approval. Healthy grants and launcher sessions remain independent;
idle or session-absolute expiry does not revoke a still-valid remembered grant. The registry
synchronously reports a positively observed approval expiry through its injected private-store
port, composed from the existing `BrowserApprovalStore.observeTime`. Thus a private read cannot
observe grant expiry and then leave the remembered key eligible for renewal after clock rollback.
The existing Activity Log records only expired-session count, remaining registry count and a closed
reason class on `coding-app-session.expired`, without a session/approval identity or bearer. This
shared BFF maintenance observation uses the existing unknown-correlation sentinel. Store or sink
failures propagate through the existing diagnostics; no failed durable write is represented as a
successful persisted observation.

Secret rotation preserves the original issuance time and absolute deadline, including repeated
rotations. The registry rejects direct rotation of idle-expired or absolutely expired authority;
knowing an old session id cannot revive it. A valid replacement starts a new inactivity window,
and inherits the exact active operation count. Each idempotent release resolves the live entry by
session id, so it decrements that inherited count and refreshes inactivity after completion.
Revoked, evicted or expired sessions cannot be revived. The registry records the count and a closed
deferred-rotation reason under the originating request correlation, without bearer material.
Both browser completion retries and the ordinary rotate route defer while an operation is active;
the rotate route returns the closed `deferred` status without replacing any cookie. Only the
existing successful rotation event records its operation count, avoiding duplicate success lines.
Snapshots, repaired cookies and replacement live streams all remain bounded by the original
absolute lifetime. Rotated HTTP cookie projections use only that lifetime's remaining full seconds,
clamped by the existing cookie ceiling; the registered rotation event records the actual
`cookieMaxAgeSeconds` without bearer material. Fresh secret issuance is not fresh human approval.
Rotation requires at least one full second of remaining original authority, matching cookie repair.
The channel checks this before replacing the original secret and again after minting; if time crosses
that boundary, it revokes the unusable replacement and cannot report a successful zero-age cookie.

#### Renewing an open window after the idle end (amendment, owner decision 2026-12-24)

A break must not end a person's work. A window therefore holds a non-extractable P-256 key that the
server binds at the moment the window is authorized: the pair request of a launcher-paired window
carries its public half beside the launcher attestation, and a browser approval that is not
remembered keeps the key it was approved with. After the idle end the window answers a `renew`
challenge with that key and receives a new session under the same session identity.

- **The cookie keeps its limits.** A session still ends after 30 idle minutes and after 12 hours, so
  a copied cookie alone stops working as before.
- **The key is not enough to renew.** It is non-extractable for scripts in the page, but the browser
  stores it in its profile, where a process of the same user can read it. Each grant therefore also
  sets an HttpOnly, SameSite=Strict renewal cookie, one per origin, sent only to the app-session
  routes and kept for up to 30 days; the server holds its digest. Renewal needs the key and that cookie, which falls under the
  same assumption as the session cookie above. A renewal cookie without the key opens nothing. A remembered
  browser approval is not a window grant and renews with its stored key alone, as before this
  amendment.
- **The grant ends after 12 quiet hours.** The time counts from the last action of the person and
  does not run while work runs. An action is a request the browser sends during real input (transient
  user activation, `x-keiko-person-action`) or an explicit operation such as a sent message. Timers,
  polling, diagnostics and renewal are not use. Work is an active operation, a command, verification
  or container run, or a coding run that is not waiting for the person; the lease that keeps a
  session for a run is not work of its own. A run that waits for an approval, a pause or an answer
  to its question is waiting for the person. Pod indexing, downloads and updates are not yet counted.
  Quiet time is added up from what the running process saw pass, so a clock that is set back neither
  extends a grant nor starts its count again. Of a gap longer than two observations (two minutes)
  only two minutes count, and the rest is recorded as `sleep-not-counted`: the computer slept, the
  process was suspended or stalled, or the clock was set forward. A long sleep therefore adds almost
  nothing to the quiet time; a short wake-up adds the time awake and at most two minutes of the sleep
  before it.
- **A second absolute limit is deliberately not applied to the grant.** Work may go on for days.
- **Sign-out, revocation and a restart end it at once.** Grants live in process memory and are listed
  under Settings → Security → Browser approvals, where they can be revoked. A browser that signs
  out, or receives another session by pairing or by proving a key, ends the grant whose renewal
  cookie it presents, also when its old session cookie is already gone.
- **Accepted consequence:** a person at an unlocked machine with an open Keiko window can act in it
  for as long as the grant lives, where the idle limit used to ask for a new connection after 30
  minutes. The device lock is the control for that case. Because sleep is not quiet time, a grant
  has no wall-clock limit: a laptop that stays asleep for days, with Keiko still running, renews the
  window when it is opened again. It ends without sleep after 12 quiet hours, at once on sign-out,
  revocation or restart, and when the browser drops the renewal cookie after 30 days without a
  renewal.

Without key storage in the browser the window behaves as before and connects again by hand. Each
grant and its end are recorded as `coding-app-session.window-grant.state` with counts and a closed
state only.

A refused `local-session` cookie repair (an unpaired browser, a stale cookie or no composed channel is
an ordinary state of a page load) returns the content-free acknowledgement with HTTP 200 and no
cookie, never a 401 that would surface as a browser console error on every unpaired load. The
existing Activity Log records `coding-app-session.local-session.denied` with the single closed
reason `authority-unavailable`, the window `count` and a closed reason histogram, one integer per
refusal reason (`approval`, `inactivity`, `invalid-clock`, `lifetime`, `proof-malformed`,
`proof-missing`, `secret-mismatch`, `session-unregistered`, `lifetime-insufficient`,
`proof-unavailable`, `channel-unavailable`). It is written at most twice per minute per composed
server: a warning alert when the pairing-denial threshold is reached (`windowClosed` false) and a
summary when the window closes (`windowClosed` true; information below the threshold), so a single
refusal below the threshold is counted under its reason instead of leaving no line (#4370). The
histogram total equals `count`. The closing summary carries the correlation id of the last refusal counted in its window; a window
belongs to no single request, so read its `count` and histogram, not its correlation, as its content.
A write that fails takes the structured diagnostic path instead of
escaping the window timer, and graph disposal writes the pending window's summary instead of
dropping it. It contains no identity, cookie or caller-provided content. A
missing, malformed, foreign or wrong proof and an absent channel are caller-controlled: any page that
reaches the loopback server can repeat them without limit, so they never write a line per request and
remain only in that aggregate. A refusal
only a registered session's holder can reach is recorded for its request:
`coding-app-session.proof.refused` names the closed expiry reason (`approval`, `inactivity`,
`invalid-clock`, `lifetime`) once, because the expiry removes the session, and
`coding-app-session.local-session.refused` records that expiry or `lifetime-insufficient` (the final
second of the absolute lifetime) with count one. These lines carry only the request correlation,
closed purpose, registered flag and counts (including presented/distinct cookie counts where
available).
They expose no bearer, session identity or personal content. Every `sessionCount` the registry and
the approval log report counts only sessions that would still verify; expired entries that nothing has
swept yet are not counted (#4370). Repeated observations of the same
HTTP request reuse its canonical generated correlation.

Reconnect evidence (#4370): `coding-app-session.paired` and the `prove` action of
`coding-app-session.browser-approval.state` record a closed `reconnect` class that says what happened
to the credential the browser presented. `no-credential` presented none (or an unreadable one);
`live-credential` still held a valid session; `ended-credential` held a session this process issued
that is no longer valid (expired, including an entry nothing has swept yet, revoked or evicted);
`after-restart` held a session id this process never issued, which an earlier process explains (a
foreign value looks the same, so the class is evidence, not proof). The registry classifies by validity
through a non-touching, non-mutating lookup before the mint, against a bounded set (4,096, oldest
forgotten first) of the ids (never secrets) it issued, so a second tab after a restart is `after-restart` as well;
beyond that bound a forgotten ended id also reads as `after-restart`. It verifies no secret and grants
nothing. These diagnostics do not widen authority
or refresh rejected proofs. Pairing acknowledgement semantics remain unchanged.

A window has one session, so one refusal answers for all of its reads. After a restart every poll
and panel of an open window used to collect its own `401`. Every read of the two shared BFF transports
now passes one gate (`session-read-gate.ts`); a few older readers that call `fetch` themselves still
collect their own refusal. The first refused read starts the shared repair, and the
others wait for it. The repair acknowledgement does not prove a session, so unless the repair
confirmed one, that first read, sent once more, decides. A refusal comes at once, so a first read
unanswered after two seconds is only slow and holds no other read. When the session is live, each
refused read is sent once more. Otherwise the server's own refusal answers further reads without a
request until the next attempt is due: after 5 to 60 seconds, when the person clicks in the window
("Try again") or returns to it, or at once when the window receives a session. This only withholds requests; it grants nothing, and
writes still reach the server and are never replayed.

A window that was answered with a refusal also asks for its session when the person returns to it,
because a sign-in in another tab gives it nothing to read. A return during the shared repair of these reads
waits for its end, and every refusal handed to a reader counts, also one given to a read that was
sent again. A window that receives a session tells its readers. So does the end of a loss that the server confirmed as a live session, unless they were told
since that loss. A read that merely succeeds tells nobody.
Readers that do not already follow that signal (the Chat's first load, the Files tree, the starting
folder and the file preview) note a refused read and ask it again then.

An admitted Chat send uses the existing paired session to refresh the inactivity window during
active conversation. The ingress check grants only entry to the route. Passive SSE, polling and
unrelated reads do not count as conversation activity. The absolute lifetime remains unchanged; an in-flight
turn has scoped activity protection only for inactivity, not absolute expiry. The existing session
registry counts Chat operations only after parsing, validation and turn admission succeed. Unparsed
bodies, rejected plaintext requests and replay responses do not acquire protection or renew idle
expiry through this activity path. Existing protected image or workspace authority checks remain
independent. Pre-admission queue waits do not acquire protection. Completion and request abort release the count
idempotently. While a valid operation is pending the session is active, even during a long provider
wait. The last release starts the normal inactivity window from completion. Rotation invalidates the old
secret while preserving the replacement session's admitted operations. Revocation, process restart,
capacity eviction and the absolute lifetime still invalidate authority immediately; release cannot
revive a removed session. At capacity, admission first removes expired
sessions, then prefers the oldest inactive session over a valid active operation. If every session
is active, the existing bounded capacity remains authoritative and evicts the oldest session. The
registered pairing result records expired-session count and a closed eviction class, without IDs.
No timer, polling or passive SSE renews it.

A Coding Workbench run is one such explicit operation that outlives the request that admitted it
(#3897): a model turn can stay quiet for longer than the idle window, and in the Keiko 1.3.0 test
the window that started a run was unpaired mid-run (`coding-app-session.expired`, inactivity).
An authenticated Start or Retry acquires an inactivity lease on the `coding-run-admission`
surface after the bounded body read. The lease covers the request through preparation and host
admission, including a wait for memory. Loss of the admitted proof generation cancels that wait.
The host revalidates the proof immediately before launching the native runtime and again at the
process spawn boundary after any asynchronous preparation. The lease extends neither the absolute
lifetime nor the browser approval deadline. On success the run lease takes over before request
protection releases. Client abandonment, a refused admission, and failed startup also release the
request lease. A passive status read can show the current memory wait only when its paired session
and admission request match the queue entry. The read does not renew the session.

Pause, Resume and approval decisions carry the same paired proof from the bounded body read into
the owning run's serial admission. The run requires the proof and client connection to remain active
before applying the control and still checks the run's Authority Envelope. If admission is lost,
the request gets the same not-found response as an unknown run, including when its body is malformed
or exceeds the control's size limit, and records the existing body-free operation refusal without a
run id. A caller whose session is still current receives the existing body rejection. An approval
or denial refused at admission leaves the pending challenge and its original deadline unchanged.

When an admitted run mutation of the existing `mutation()` funnel answers with the run in `starting`,
`ready`, `running`, `awaiting-approval` or `stopping`, the requesting session holds the existing
operation lease on the `coding-run` surface, correlated by the run id, once per session and run.
A run-state observation every five seconds only releases that lease once the run has left those
states (paused by the human, settled, taken over, recovery-required or gone); it never renews,
extends or re-acquires anything, and holding the session again after a pause takes a new admitted
mutation. A run paused for an operator decision (a `pauseReason` is recorded) is waiting on the human
exactly like `awaiting-approval`, so it keeps the lease; a pause the human chose does not.
A rotation preserves the run's existing lease even before another mutation. On the next admitted
mutation, the lease owner transfers its tracked credential by releasing the preserved lease and
acquiring exactly one replacement lease. An unreadable
run state counts as settled, each lease releases independently, and either failure records a
body-free server diagnostic. The lease protects only inactivity, like every other: revocation, restart, capacity
eviction and the absolute lifetime still end the session at once. The channel can hold a lease
for every run at the supported parallel Workbench limit, including run-addressed Retry. Before
refusing another run at capacity, the channel observes its held runs and releases settled leases.
Each run can hold four browser sessions. A session the registry revoked, evicted or expired
gives up its place before that bound refuses another session, and graph disposal releases every
lease as `aborted`. The
existing `coding-app-session.operation.state` acquisition and release lines record it.

The same admitted-operation protection covers normal Chat regeneration and Git-description work.
The registered `coding-app-session.operation.state` event records acquisition and idempotent release
through the existing session activity port: a closed surface and release reason, observed concurrent
operation count, authority state and elapsed duration. A release records settlement or cancellation,
not model success. Its authority observation does not refresh idle time; unavailable or custom-port
counts are omitted rather than invented. No bearer, session ID, folder path or conversation body is
included. If an injected activity port throws, the existing safe process logger receives the same
body-free state; telemetry cannot turn completion or cancellation into a new request failure.

#### Retained Chat reviews and a returning person (2026-12-24)

A Jira write review that was shown and whose connection then closed keeps its worker, bound to the
app session that started the turn (#4287). That session must stay live: its sign-out, revocation or
expiry ends the review. The person often returns with a new session, because opening Keiko again
pairs again and another browser holds no cookie. While the starting connection is open no other
session may see, decide or stop the review. Once it has closed (also by a reload or a dropped
connection), another paired session may do all three, however it was issued: launcher, approved or
remembered browser. All belong to the one local person. A session that takes over and decides must
stay live too, until the turn ends. This widens who may see, decide and stop and grants nothing else: sessions are
still issued only by the paths above, the action, digest, chat, expiry and one-use claim are
unchanged, and the first decision wins. The Activity Log records a digest of the session that took
over (`chat.approval-continuation.state`, phase `resumed`) and of the session that decided
(`chat.tool-authority.operation`). A server restart still ends the review with the turn.

### D6 — Fail closed to the content-free projection, never to an error that reveals content

The BFF answers a request without valid browser authority with the same refusal for every object on
that route. After admission, each channel operation retains its constant content-free projection
when it has no authorized content to return. This mirrors the existing `idle()` snapshot and the
content-free SSE reset frame.

A successful content-free terminal SSE snapshot is an accepted write followed by stream closure.
It is not backpressure. The writer separately handles a false write result and an actual write
exception, including the initial reset, live snapshot and heartbeat. Closure must not turn a
successful terminal write into an error or allow a previously queued snapshot to reopen the
stream. Existing stream counters and correlated activity-log events record genuine write errors.

A false write result is Node's own buffer accounting above the high-water mark; it does not by
itself mean the reader stalled. In the Keiko 1.3.0 test one near-capacity activity snapshot to an
idle local browser closed the live stream as `sse-backpressure` (#3897). The writer therefore waits
for `drain`, keeps only the newest pending snapshot while it waits (a later snapshot supersedes the
pending one; a terminal frame still ends the stream once written) and skips heartbeats meanwhile.
Only a stream that does not drain within `CODING_APP_SESSION_STREAM_DRAIN_TIMEOUT_MS` (since
2026-10-28 the shared SSE stalled-reader bound of 30 s, previously one second; ADR-0173) is a stalled
reader: it records `sse-backpressure`, stops its live source and closes, exactly as
before. The KEIKO-0225 regression pin for that diagnostic was relocated to this bound, not relaxed.
The live stream's closed line counts `drainWaitCount` and `coalescedSnapshotCount`; a replaced snapshot's text deltas travel in the newer one (`carriedTextDeltaCount`), or are left to page reads when they would pass the delta count or frame budget (`carryFallbackCount`). The browser
reconnects a dropped live channel by itself, at most five times with growing pauses, and gets a
fresh budget only after a reconnected channel stayed live for 30 seconds; the Reconnect action
remains after the last attempt.
The routes log the session's lifecycle body-free (PR #3452, F65): a pairing that issued a session
(`coding-app-session.paired`), a rotation, a sign-out that revoked a session, each fetch stream's
opening, live or content-free, and a live stream's close with how long it stayed open. A denied
pairing or rotation writes no line of its own and stays in the rate-limited aggregate diagnostic
(KEIKO-0838); a sign-out that revoked nothing (no session behind the cookie, or a repeated sign-out)
writes none either, so the log never shows a sign-out that did not happen. A
pairing fragment that arrives by same-document navigation (after a lane restart, say) is redeemed
like a boot fragment, and every session read in the window runs again after it.
This includes the private Chat skill selection and an already-open skill library: both subscribe
to the shared session-redemption notification. Their reads are refreshed after any earlier pending
read settles, so stale unavailable results cannot suppress recovery. The dialog and unsent message
remain mounted; selection, upload and dispatch still require the server's verified session.
Existing session-pairing and `skills.library.operation` lifecycle records show the recovery without
recording skill bodies or introducing a separate diagnostic stream.

The browser bounds pairing and existing-session confirmation with the same 15-second local
session transport deadline. A stalled pairing request therefore releases the shared boot wait;
the attestation is never replayed. Its failure records the request or echoed response correlation,
closed error class and body-free original error evidence through the existing client diagnostic
owner. This deadline applies to local session establishment, not model generation. A later
content-free confirmation acknowledgement still does not establish that the session was approved.

### D7 — The CI pairing fake mints read authority and is therefore production-unreachable by construction

A deterministic fake pairing port exists for CI so the channel is testable without a real launcher.
Because it mints read authority, it is exactly the seam class the epic's anti-false-green rule
targets. It is injected only at the test resolver seam; production composition never constructs it
and never falls back to it, identical to the runtime start-confirmation and production-ports
pattern. A negative test asserts on production composition that, without an injected port and
without launcher authority, no session is issuable and the channel stays content-free — the fake is
unreachable, not merely unused.

### D8 — Conversation images use session-bound opaque custody, not browser paths

A local human may stage an image for the selected chat model through the paired app session. The
browser uploads bytes only to the loopback BFF and retains an opaque reference plus body-free
metadata; it never sends a filesystem path. The BFF seals bytes in the dedicated bounded local
secret vault and binds the reference to the app-session id and rotation count, project, chat, MIME,
size, digest, and expiry. Immediately before the Model Gateway call, the BFF revalidates that full
binding, the current app session, the explicit delivery intent, and the selected model's image-input
capability. Only the existing Model Gateway content-part contract receives the resulting data URL.
SQLite chat text, evidence, diagnostics, and delivery projections remain body-free. Hard chat purge
deletes bound sealed blobs before deleting the chat row and fails closed when the vault cannot be
listed or a bound blob cannot be deleted. A record that cannot be decrypted names no chat, so the
purge counts it in `chat.deletion`, leaves it on disk and does not let it block the deletion (#4667).
The attachment delete route and the expiry cleanup also delete sealed blobs, each for its own bound
reference. Removing a repository from Keiko (#4666, #4667) deletes them for a whole repository: the BFF
enumerates the removed repository's sealed blobs once before its rows go, deletes them only after the
rows are committed away, and reports a failed deletion once as a body-free diagnostic instead of
failing the removal (the blob then keeps its time to live). A vault that cannot be listed, or a
record that cannot be read for another reason, leaves the repository in place for a retry. A record
that cannot be decrypted names no chat: it is neither deleted nor allowed to block the removal, stays
on disk and is counted in `project.removal`, as a single chat deletion counts it in `chat.deletion`.
The browser only revokes its previews and empties its staging area for the
removed repository's chats; it never sends a delete request for them.

**No new pairing while a Windows run or check works without a sandbox (amended 2026-12-23).** The
Windows launcher description relies on confinement. Two things on Windows run without it while
they execute what the project or the model wrote, and the first can outlive a restart of Keiko:

- a run that the person started like OpenCode alone, with its shell (ADR-0163): from its launch
  until it is released, the undo window after it ended included, because Keiko cannot prove that
  nothing its shell started is still alive;
- a project check that runs on the host because the supervisor is refused (ADR-0043 D21): from the
  moment the host is chosen until the check ended. A run without a shell starts no other such
  program and pairs as usual between its checks, as it does when the supervisor works.

While either goes on, and while Keiko looks after an interrupted run (below), the server pairs no
new browser. One hold (`coding-app-session/pairingHold.ts`) is told by the runtime, the verification
runner and the startup check, and asked by the app-session channel:

- The channel refuses every pairing proof, whoever minted it (Connect browser, `keiko start`,
  `dev:start`), and records the refusal as `unconfined-run` in the denial summary. A proof minted
  before the last such hold was released is never redeemed afterwards.
- The Connect browser route mints nothing and opens nothing; it answers `held`, and the page says
  so and names the next step: go on in the browser that is connected already, connect after the run
  has closed, or restart Keiko, wait up to a minute and try again.
- Browsers that are paired keep their sessions, and approving another browser from a paired one
  stays available: neither puts a proof on a command line.

When the last hold ends, the server starts a new pairing generation. A fresh handoff from the
server's browser opener carries that generation in its signed request identifier. A wall-clock
correction cannot make an earlier handoff eligible. If startup recovery already held pairing, the
initial handoff made independently by `keiko start` or `dev:start` cannot prove it was issued after
the release. A person opening that page can use Connect browser for a fresh handoff after recovery.
Attestation freshness and single-use checks still apply.

The hold lives in the server process, so a restart ends the hold of the run itself. A restart does
not prove that the programs of an interrupted run without a sandbox have ended. Pairing therefore
stays held after a restart while Keiko looks for them (ADR-0043, "After an interrupted plain run"),
for at most 60 seconds (`RUN_END_WAIT_MS`), the bound that already limits how long an ended run keeps
its folder:

- It starts while the server is composed, before the first request can be answered, for every run
  that startup checks. Several runs are checked one after the other, but the 60 seconds count for
  all of them from that start.
- It ends for a run when its check has answered, whatever the answer is, when the check fails, when
  the 60 seconds have passed, or when the server stops. A check that is still going on then
  continues, and its result reaches the note at the run as before.
- `coding-app-session.pairing-hold.released` records each release with its cause: `proven-ended`,
  `not-proven`, `bound-passed` or `shutdown`.
- Without a run to check, nothing is held.

The limit is a decision for the person: a restart ends every launcher-paired session, so a hold that
waited for a proof Windows may never give would leave them without any browser. After the release
Keiko pairs again although the end of such a run may be unproven; the note at the run says so.

One exception to the inactivity limit follows from it, wherever this record says that a session ends
when that limit is reached: a session that was still valid when the hold began does not lapse by
inactivity while the hold lasts, because its person could not get another one. Revocation, the end of
an approval, a restart and the absolute lifetime end it as before. After a restart the exception
lasts as long as the hold, 60 seconds at most. Where the end of a run stays
unproven while Keiko goes on running, its hold lasts and keeps such idle sessions alive until a restart or the absolute limit.

## W1.5 finalization (Issue #2478)

W1.5 enforced this authority inside the content-bearing handlers and finalized the D2 and D4
session mechanism. Its handler projections still apply after the shared admission in D2.

### F1 — Route enforcement and the session-annotated content-free projection

All three runtime-question routes (`…/runs/:runId/questions`, `…/questions/answer`,
`…/questions/reject`) resolve the app-session read authority BEFORE any runId or runtime
resolution. An unauthenticated list read receives the one constant projection
`{ session: "unpaired", questions: [] }` (HTTP 200) regardless of run existence, runtime
configuration, or pending-question state; unauthenticated question mutations receive the same
not-found result an unknown run yields. This preserves D6's intent — no `401`/`403`, no response
that distinguishes "not paired" from "does not exist" — while refining its byte-identity wording
for the question surface: the `session` facet reflects exclusively the validity of the caller's
own presented cookie, never the existence of protected content or of anyone else's session. The
refinement exists because the product requirement "revocation surfaces as an honest re-pair state,
never a silent empty list" is unsatisfiable with a projection that is byte-identical between a
paired-empty and an unpaired read; the W1.4 generic channel snapshot keeps its strict
byte-identity. A route-table sweep test (`contentRouteEnforcement.test.ts`) holds the invariant
that no route in the runtime or app-session groups releases question text to a cookie-less,
forged, or revoked caller.

### F2 — Cookie path widened exactly to the enforced surface (D4 refinement)

The session cookie's `Path` widened from `/api/coding-workbench/app-session` to
`/api/coding-workbench`, because the browser must present the cookie to the enforced
content-bearing runtime routes. The `Path` attribute is browser hygiene, not a security boundary
(RFC 6265 §8.6); `HttpOnly`, `SameSite=Strict`, and the loopback host scope continue to carry the
bearer-protection properties, and the BFF is the only receiver on every covered path.

### F3 — Launcher-to-browser attestation delivery (D2 finalization)

The trusted launcher (`keiko start`, `keiko restart`, and `npm run dev:start` by default;
`--no-open` is the explicit headless opt-out, and `--open` remains compatible)
generates the process-scoped secret, provisions it to the BFF on the child's standard input (or,
where the launcher cannot write it — the managed native UI supervisor — in an owner-only,
exclusively created file in Keiko's state directory that the BFF reads once and deletes), and hands
the browser exactly one single-use, freshness-bounded attestation
in the boot URL **fragment** (`#keiko-app-session=…`). The fragment never travels over HTTP; the
desktop shell redeems it against the pair endpoint on boot and immediately strips it from the
address bar and history entry, whether or not it was well-formed. Accepted residual risk, named
precisely: during the browser hand-off the fragment URL can be transiently visible to another process
of the same user (see **Opener delivery** below), which could race the browser and redeem the
attestation first. The exposure is bounded by single-use redemption, the freshness window
(`CODING_APP_SESSION_PAIRING_MAX_AGE_MS`, 120 s after minting, sized for a slow cold browser start
because the launcher mints before the browser starts, #4801; at most 30 s for a claim from a clock
ahead of the server; the handoff page lives at least as long), and — decisively — the honest re-pair state: a stolen redemption leaves the legitimate window
visibly unpaired instead of silently compromised. Relatedly, and made explicit here: the
launcher secret never enters an exec environment. Process environments are same-user-readable on
common platforms (`/proc/<pid>/environ`, `ps -E`), and on macOS `sysctl(KERN_PROCARGS2)` answers
for any process of the account with no Seatbelt rule gating it (ADR-0137 D10), so a native Coding
run's shell could otherwise read the secret the BFF was started with and mint its own attestation.
The BFF keeps the secret in an in-memory environment view only and removes every launcher name from
its `process.env`, so no child inherits it; `coding-app-session.launcher-secret.resolved` records
which channel answered and whether the secret was provisioned, absent or rejected, never the secret.
The file channel reads only the launch's own owner-only artifact under the state directory, never a
link, FIFO or other non-regular file, and is not offered on Windows, where POSIX modes protect
nothing; the launcher deletes that artifact on every outcome. A foreground `keiko ui` started with
no launcher at all is its own launcher: it draws a fresh secret in memory (`self`), so its Connect
browser flow pairs without any secret leaving the process.
The development lane follows the same rule: `dev:start` writes the secret to the runner's standard
input and the runner to each BFF it starts. A lab or test harness may still provision it in the
environment, which the BFF honours and then strips. The asymmetry (a read secret mints unlimited
silent sessions, whereas a stolen attestation is one visible, time-bounded redemption) is why the
secret's confinement is load-bearing and why the native shell's direct injection remains the target
posture. The Keiko Native shell replaces this hop with direct cookie injection and retires the
residual risk. Another start against a running BFF writes an owner-private, single-use
`ui.browser-open` request bound to its PID and launch identity. The running trusted launcher
consumes that request and opens a fresh fragment attestation using its process-private secret.
It also receives the requesting CLI correlation and validated loopback hostname. It mints a fresh
child correlation whose parent is that request; the hostname preserves the customer's cookie
origin while the listener remains bound to loopback. Unsafe, malformed or mismatched requests
produce one closed refusal per uninterrupted refusal reason. A healthy older launch without a
verified launch identity reports `restart-required`, not a fabricated process fault.
The requesting process receives no secret or attestation, and no HTTP caller gains a
session-minting path. Unsafe or mismatched requests fail closed. Older launches without this
channel require a restart.

The default also covers existing `keiko init` project scripts, whose plain `start` invocation must
perform the authenticated browser hand-off without a script migration. The launcher preserves the
project working directory, state directory, and gateway configuration environment during this hand-off.
Platform browser openers receive only the allowlisted OS session environment. The launcher secret,
launch identity, and provider credentials never enter the browser process tree.

**Opener delivery (amended 2026-12-17 and 2026-12-22).** No browser opener receives the pairing URL
as an argument. One rule, `browserHandoffUrl` in keiko-security, decides what it receives instead,
for `keiko start`/`restart`, the running UI's browser request, the server's Connect browser action,
`dev:start` and the portable review harness alike. Managed browsers commonly refuse `file:` pages by
policy, which left Keiko impossible to open, so macOS and Windows write no page:

- **macOS:** Apple's own `/usr/bin/osascript` runs a fixed program (`resolveMacUrlOpener`) that reads
  the loopback URL from its standard input and gives it to Launch Services through `NSWorkspace`.
  Launch Services delivers it to the browser as an Apple event, so no process carries the URL in its
  arguments, which a confined native run can read (`KERN_PROCARGS2`). The program sends no command
  to another application, so macOS asks for no Automation permission. It needs no administrator
  right and installs or compiles nothing. Application control may refuse osascript: when it cannot
  start, exits with an error or is killed, `deliverBrowserHandoff` makes one further attempt with the
  one-shot page described for Linux, opened by `/usr/bin/open`. An opener that ran out of time gets
  no second attempt, because it may still open its window. A Mac that refuses osascript and whose
  browser refuses `file:` pages cannot be opened by Keiko itself; the second attempt also follows the
  account's default application for HTML files, which may not be a browser. The repository's own `dev:start` and review
  harness go through `deliverBrowserHandoff` as well.
- **Windows:** the fixed PowerShell opener reads the loopback URL from its standard input. Work
  without a sandbox is covered under **No new pairing** above. The page
  added no protection there: a Windows Coding run is confined in an AppContainer without a network
  capability (ADR-0043 D21), which cannot open another process of the user to read its command line
  and cannot reach the human port (`scripts/testing/test-windows-relay-confinement.mjs` proves both
  against a canary, with an unconfined positive control). Accepted residual risk, named precisely:
  the URL is in the browser's own command line while that process starts, where a process of the same
  user running outside an AppContainer (a language server, a Git hook, a verification step without
  the step supervisor) could read it, exactly as it could read an owner-private page. Such a process
  obtains at most the one attestation, single-use and fresh for 120 s, and a stolen redemption leaves
  the person's window visibly unpaired. The opener loads the module of `Start-Process` before its
  5 s limit starts, as part of the host coming up: PowerShell's first use of its modules can take
  longer than that limit. Application control that enforces script rules puts PowerShell in
  Constrained Language Mode, which refuses .NET methods such as those of `[Console]`. The opener's
  own statements therefore use cmdlets and the pipeline only; the start marker and the inner limit,
  which need such methods, run in Full Language Mode alone. The program ends with an exit status of its
  own once the browser was started, and only that one counts: application control can run a message
  program in place of PowerShell, whose end with 0 opened nothing. An opener that hangs, before its inner
  limit starts or without one, is ended by its caller after 65 s; `keiko start` has printed the
  address before that.
- **Linux:** the `file:` URL of a one-shot owner-only page in Keiko's state that forwards to the
  pairing URL. `xdg-open` and the browsers it starts take a URL only as an argument, and a Coding
  run's namespace backend may share the host's process list, so a direct URL would show the
  attestation to that run. A Linux browser that refuses `file:` pages by policy, or that is packaged
  without access to hidden folders, therefore still cannot be opened by Keiko (community tier,
  ADR-0183).

`security.browser-handoff.delivery` records the decision (`handoff-page`, `opener-stdin`, or
`handoff-page-fallback` with how the macOS opener failed).

`cli.lifecycle.browser-handoff` records the headless/requested/delegated/failed/refused/restart-required
outcome and whether the hand-off
carried an attestation, without recording the URL, fragment, cookies, or secret.

### F4 — Contract promotion (the scheduled D12 batching)

The channel wire shapes, the pairing-attestation wire shape, the launcher-secret environment
contract, and the fragment codec moved to `keiko-contracts` alongside the browser client and the
channel-carried question payload (`{ session, questions }`, unchanged question bounds), exactly as
the consequence below scheduled for W1.5.

## W1.9 finalization (Issue #2482)

W1.9 binds the Code-task changes view to the existing generic Git readers and finalizes the
managed-worktree posture this ADR deliberately deferred.

### F5 — Generic Git reads are session-gated for resolved managed roots

After the dispatcher admits the browser, each generic `/api/git/*` reader applies its existing
repository policy. For a **resolved real root** inside the managed task-worktree root, the shared
resolver independently requires the same paired app session. The check lives once in the shared repository-resolution choke point,
before Git membership or content is read, so status, raw and structured diffs, history, blame,
branches, summary, and remotes cannot drift into different postures. Classifying the resolved root
rather than the query spelling closes trailing-separator, dot-segment, and symlink aliases.

An internal call without valid authority receives each managed reader's existing
schema-valid, content-free unavailable projection: empty changes, empty diff, empty entries, and no
distinct authentication error. The response does not reveal managed-worktree content or root
existence. A valid session enables the bounded existing readers; no new Git route, parser, or durable
content store is introduced.

### F6 — Browser API families share the same scoped bearer

Pairing, confirmation, rotation, and sign-out share one cookie path inventory. Its scopes cover
ordinary browser APIs and both voice transports. The inventory excludes runtime capability paths,
static assets, and health. Deployments refresh the path projections on the next confirmation of a
live browser session. The proof and the existing registry expiry apply to each projection.

Managed workspace resolution, cloning, diagnostics, private skills, and connector approvals still
apply their own domain checks after browser admission. A session establishes caller identity for
the route and leaves every downstream authorization decision in its existing owner.

Using a private skill in Chat requires the same live paired authority independently of client
selection preconditions. Productive selected-skill admission verifies it before persisting a user
turn. Each buffered, streaming, regeneration and grounded physical model attempt revalidates the
captured session identity and rotation, including retries. Missing or revoked authority refuses
without dispatching the skill. Chat requests without a skill still require the browser session.

If a previously loaded Chat skill selection becomes unreadable, the composer preserves it and
keeps sending blocked until a fresh selection read succeeds. A concealed not-found response alone
does not prove session loss: the existing browser-approval inspection must report unavailable
before the UI directs the person to **Connect browser** (#4407). This recovery hint never clears or
changes the selected skill, and reconnection triggers the existing selection refresh. No-skill Chat retains its server-checked no-selection precondition. The existing
`client.composer.activity` operation records only the closed `skill-connection-unavailable` state.
The inspection API and its response validators load only after the concealed read, keeping their
Workbench dependencies outside the initial desktop bundle. The failed selection remains protected
while the module loads; a superseded Chat/read cannot start the inspection or adopt its result.
Module-load failures use the existing body-free selection diagnostic and grant no access.

The governed unit-test-generation and bug-investigation workflows take an explicitly selected
skill on `POST /api/runs` (#4025 AC1): the request names only its identity, revision and digest,
never its text, and is not inferred from any Chat selection. Launch reads it only from the paired
session and refuses one that is already gone (409 `SKILL_SELECTION_CHANGED`). The run binds that
exact revision. Every model call, including a repair after a rejected patch and the gated apply,
carries its instructions once ahead of the first user message, outside the run's budget port so
they are counted with the prompt. Every physical attempt, a gateway retry included, resolves the
revision again and asks the run's own Authority Envelope again; a deleted or corrupted revision or
a revoked run sends nothing further and fails the run without an appliable patch. The body never
enters the workflow input, the report or evidence; `skills.workflow.attached` records the identity,
byte size and closed refusal reason only.

No live bearer is issued at the broader `/api` ancestor or to unrelated BFF routes. Issuance and
sign-out also expire the retired `/api` and `/api/editor/local-history` projections. `Path` remains
browser hygiene, not a security boundary. `HttpOnly`, `SameSite=Strict`, loopback host scope, hashed
server storage, rotation, revocation, and expiry remain unchanged.

### F7 — Run-to-worktree binding stays single-sourced and read-only

The changes view derives its root only from `WorkspaceBinding.activeRoot`, which by contract equals
`gitDeliveryRoot`, `editorProjectRoot`, and the managed worktree path. It selects only paths returned
by the bounded status reader and fetches one whole-file diff at a time. Runtime change events trigger
a debounced refresh; there is no polling loop. Losing the binding immediately clears the view, and an
unavailable session clears content rather than retaining a stale diff. Durable evidence continues to
carry counts and digests only.

This is a uniform product content posture, not an operating-system read-authority guarantee: another
same-user local process can read on-disk worktree files directly. The app session prevents Keiko's
generic HTTP routes from becoming an unauthenticated content projection; it does not claim to revoke
local filesystem authority.

## Research-grant finalization (Issue #2644)

Approved research domains are model-selected content, just like the pending host and request line.
`CodingWorkbenchRuntimeSnapshot` therefore excludes research grants structurally for every caller;
the status and run-snapshot routes cannot expose a grant even if a future server call site forgets
to branch on session authority. Both pending review state and the live grant travel only through
the combined, authenticated `/runs/:runId/research` channel payload. An unpaired read returns the
single `{ session: "unpaired" }` projection before run resolution, independent of run or grant
existence.

The general status handler still consumes its request context to enforce an exact, input-free
transport contract: any query parameter is rejected. It does not session-branch the snapshot,
because doing so would create two general status projections and weaken D3/D6; the stronger
owner-layer invariant is that neither projection can represent model-selected research content.

## Approved-skill channel (Issue #3417)

The approved skills of a run are catalog state, not model-selected content, but they name what the
run may do next, so they ride the same authenticated channel rather than the general projection:
`GET /runs/:runId/skills` answers the paired operator with the closed, body-free record discovery
reports the model — the pinned `id@version`, the source digest, one closed category, the catalogued
capability ids, the compatibility range and the readiness the catalog itself can tell. The live
authority and the remaining budget are facts of one invocation, not of the catalog, so they stay out
of this view and can never be spent by looking. An unpaired read returns the single
`{ session: "unpaired" }` projection before run resolution, independent of run, catalog or skill
existence, and `CodingWorkbenchRuntimeSnapshot` carries none of it.

## Memories-used channel (MemoriaViva in the Workbench)

The memories a run used are the person's own memory text, so they ride the authenticated channel
only: `GET /runs/:runId/memories` answers the paired operator with each memory's id, a redacted
excerpt and how it came (`start` context or `recall`), read now within the run's own scopes, so a
memory forgotten or moved since is no longer listed; `partial` says the run used more than the list
holds. The list comes from one shared ledger, so it stays readable for a retained run after its
actor retired. An unpaired read returns the single `{ session: "unpaired" }` projection before run
resolution, and neither the snapshot, the SSE projection nor the Activity Log carries memory text.

## Slash-command channel (ADR-0137 D10, C02)

The slash commands a run's runtime lists are the runtime's own untrusted display text, so they ride
the authenticated channel as well: `GET /runs/:runId/commands` answers the paired operator with the
names and one-line descriptions the runtime reports right now, bounded and duplicate-free by the
contract (templates never leave the runtime), and nothing for a run that is not live or whose profile
offers no commands. The read consumes no revision and no request id. An unpaired read returns the
single `{ session: "unpaired" }` projection before run resolution, independent of the run and of the
listing, and the general snapshot carries none of it.

## Pending-message channel (ADR-0137 D10, S07)

The messages the operator sent into a running turn that the runtime has not handed to the model yet
ride the authenticated channel as well: `GET /runs/:runId/inbox` answers the paired operator with each
message's id, delivery (`steer` or `queue`) and the operator's own one-line preview, bounded and
duplicate-free by the contract, in the order the model will receive them, and nothing for a run that
is not running or whose profile takes no delivery. The read consumes no revision and no request id;
the withdrawal or promotion of a message is the revision-bound `POST /runs/:runId/inbox` behind the
mutation funnel. An unpaired read returns the single `{ session: "unpaired" }` projection before run
resolution, independent of the run and of the inbox, and the general snapshot carries none of it.

## Consequences

- W1.5 can enforce this authority on the content-bearing routes and migrate the runtime-question
  reads onto the channel without inventing a second session mechanism; W1.6–W1.9 project transcript,
  plan, tool activity, and run-scoped diffs through the channel's content source.
- The channel is runtime-neutral: the deferred Codex follow-up epic reuses it unchanged.
- Every live session still expires on restart. An explicitly remembered browser can establish a
  fresh session within its original bounded approval through proof of possession; session-only
  browsers require fresh human approval or launcher pairing. Durable public approval metadata lives
  in the existing protected UI store, and never makes a prior cookie survive restart.
- The content-free status/SSE surface keeps its event contract and requires the paired browser
  session at HTTP admission.
- The channel wire types are held in `keiko-server` for this wave and promoted to `keiko-contracts`
  alongside the browser client in W1.5, so the single contracts measured-surface change and its
  perf-evidence regeneration are batched there (the issue's D12 guidance) rather than incurred
  standalone here. Nothing consumes the wire types across the package boundary until W1.5, so this
  wave touches no measured surface.
- The launcher-to-browser attestation delivery is intentionally abstracted behind the port until
  W1.5; the server authority is nonetheless real and adversarially tested here, so the security
  prerequisite is genuinely discharged rather than deferred wholesale.

## Alternatives considered

### Treat loopback + Origin + CSRF + `runId` as sufficient

Rejected. This is precisely the gap the #2377 audit found. Every one of these is replayable by a
same-user local process; none binds the reader to the authorized, launcher-paired browser session.

### Carry the session as a URL token, a readable cookie, or browser storage

Rejected. Any bearer placed in a URL, a non-`HttpOnly` cookie, `localStorage`, `sessionStorage`, or
the Cache API is extractable by page script or observable in logs, history, and crash reports — the
exact leak sinks the threat model forbids. An `HttpOnly`, `SameSite=Strict`, host/path-scoped cookie
is the only presentation that keeps the bearer out of every named sink.

### Widen the `EventSource` union to carry authenticated content

Rejected. Status streams use their existing content-free EventSource union, with the paired
session cookie at ingress. Content-bearing projections use the distinct fetch channel.

### Use object-specific errors for unpaired requests

Rejected. The shared ingress refusal is independent of object existence. The channel and
repository resolvers keep their existing content-free projections when their own checks fail.

### A durable or encrypted session store now

Rejected for this wave. A durable bearer store adds an exfiltration surface and defeats free restart
expiry; the encrypted Code resume store is a deliberate Wave-3 deliverable, and the Wave-1 transient
authority becomes its feed rather than being reworked. The separate owner-requested Coding
History workflow (#3560, ADR-0137 D4) reuses the existing local conversation store; it does not
persist the app-session cookie, runtime authority, or sidecar credentials. History reads and
updates require a currently paired app session, including after a process restart.

### Enforce the boundary on the existing content routes in this ADR

Rejected as scope. W1.5 owns route enforcement and the question-read migration; conflating them here
would edit the same route files two agents must not co-own and would couple the primitive's review to
the migration's. This ADR delivers the primitive, the authority, the CI fake, and the proof.

## References

- [ADR-0137](ADR-0137-server-owned-coding-runtime-contracts.md) D4 — content-bearing events are
  "transient, bounded, and access-controlled"; this ADR defines that access control.
- [ADR-0124](ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md),
  [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) — the authority and autonomy
  model this boundary sits within.
- [ADR-0135](ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md) — the deterministic
  `dev` delivery path the implementing PR follows.
- Issue #2377 (closed) — the original audit finding and threat model carried verbatim here.
- Epic #2473 Wave 1 — W1.4 (#2477) authors this ADR; W1.5 (#2478) enforces it on content routes.
