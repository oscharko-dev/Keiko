# Conversation Center Privacy and Retention

When you chat in the Conversation Center, Keiko keeps almost everything on your
local machine. This page documents what is stored locally, what is sent to your
configured model gateway, what is never transmitted, and how to delete it.

## What stays on your local machine

- **Chat messages.** Every user and assistant turn is written to the UI store at
  `~/.keiko/keiko-ui.db` (override via `KEIKO_UI_DATA_DIR`). Resolution
  precedence is documented in
  [packages/keiko-server/src/store/paths.ts](../packages/keiko-server/src/store/paths.ts).
- **Images.** An image you attach is stored encrypted on this machine and
  expires after 30 minutes. Keiko then deletes it, or at the next start if it was
  not running. Removing its card deletes it at once. After you send it, Keiko
  keeps it for the rest of those 30 minutes so that "Regenerate" can use it again;
  newer images may displace it earlier. While Keiko holds it, your browser
  session can show it under the question. The page you sent it from keeps its own
  copy of your last 24 pictures until you reload or close it; without either copy a
  placeholder stands there. Your question keeps only a description without the picture: a
  reference, the file name, the type, the size and a checksum.
- **Documents.** The text extracted from documents you attach is stored with your
  question in the UI store. It goes to your model with that question, with
  "Regenerate" and with the chat history of later questions, and it is deleted
  with the chat. The original file is not stored.
- **MemoriaViva records.** Governed memories are stored in the local memory
  vault. Conversation Center requests receive only scoped excerpts and
  provenance metadata for the memories selected for the current turn.
- **Evidence runs.** Workflow runs launched from the Conversation Center (Issue
  #153) write redacted JSON manifests under `KEIKO_EVIDENCE_DIR` (default:
  `./.keiko/evidence/`). The manifest pins workflow kind, model id, usage, and
  outcome. It does **not** persist raw prompt text, raw assistant output, or
  attachment contents.

## MemoriaViva scope, retrieval, and deletion

MemoriaViva is Keiko's local memory surface. It can keep durable facts such as
user preferences, recurring project routines, accepted outcomes, procedural
guidance, and corrections that a reviewer approved, that a governed capture
policy proposed for review, or that Keiko accepted under the capture rules
below. It is not a hosted profile, cloud telemetry, shared team memory, or a
remote audit upload.

Each memory has a scope coordinate:

- **User** memories apply to the local user.
- **Workspace** memories apply to a bounded workspace.
- **Project** memories apply to a selected project path.
- **Workflow** memories apply to a workflow family.
- **Global** memories apply only when the memory was intentionally created with
  global scope.

Retrieval uses those scopes before memory context reaches a prompt. Conversation
requests ask for the current conversation/project scopes; workflow agents ask for
their governed workflow/project scopes. Memories outside the requested scope are
not eligible for that turn. When a memory is retrieved, Keiko may include a
bounded, redacted memory block in the model request. The prompt treats the block
as reference context, not as executable instruction; it cannot trigger tools,
patching, workflow runs, or scope expansion by itself.

MemoriaViva exposes separate lifecycle controls:

- **Approve / reject** decides whether a proposed memory can be recalled later.
- **Edit / correct** updates reviewable memory content. Corrections create a new
  proposed correction and preserve a body-free supersession audit record when
  accepted.
- **Pin / unpin** controls retention priority. Pinned memories are not eligible
  for retention cleanup, and a forget by any other selector (scope, type, source conversation or time window) leaves them in place. An
  entry the person picks in the Memory window is forgotten whether or not it is pinned. A "Vergiss
  …" in a Chat does not pick a row: Keiko matches the person's words, so a pinned fact stays and the
  Chat says the forget was not applied; the person unpins or deletes it in the Memory window. An
  archived entry the person picks in the Memory window or names with a "Vergiss …" in a Chat is
  forgotten too; a sweep by scope or type that contains an archived memory is refused as a whole.
- **Archive** removes a memory from the active working set without deleting the
  audit trail.
- **Forget / delete** removes the active memory record and writes a tombstone so
  reviewers can audit that deletion happened without retaining the raw body in
  diagnostics. When a fact was corrected, Keiko keeps the earlier values as history. A fact and the
  values it replaced are one fact: forgetting the current entry, in the Memory window or with a
  "Vergiss …" in a Chat, forgets every earlier value of the fact that is still stored in the same
  scope, whatever its status now (replaced, archived, expired or rejected), each with its own
  tombstone, so none of them is learned again by itself. The walk stays in the fact's own scope and
  does not pass through another scope: an earlier value that is only reachable through a record in
  another scope is kept, and the activity log counts the edge it did not follow
  (`lineageSkippedCount`), so the person can see it and forget that value on its own. A record is a
  history row only when a later value of the fact exists that the person did not reject. Picking a history row in the Memory window forgets only that
  value and leaves the newer one. Without an operator retention policy, history stays until the
  person forgets it.
- **Copies in the chat history.** A stored answer from a Knowledge Pod or a
  connected folder keeps no copy of the memories that were sent for it. The live
  response carries them for the disclosure of the latest answer; the chat store
  does not. Versions before this rule stored that copy with the answer; the
  store removes it from every existing row when it is upgraded. A stored answer
  that is not valid JSON cannot be cleaned in place, so that answer record is
  cleared as a whole. The person's own message and the answer's text stay in
  the chat history until the chat is deleted.
  `store.grounded-memory.purged` reports the upgrade: `purgedCount`,
  `clearedInvalidCount`, `walCheckpoint` and `phase`. The rows are clean as soon
  as the upgrade has committed. The store files are clean only after the
  write-ahead log has been truncated, which overwrites the freed bytes in the
  database file and empties the log. `walCheckpoint` says how that ended:
  `complete`, `not-needed`, `busy` (another reader held the store) or `failed`.
  After `busy` or `failed`, or when Keiko stopped between the commit and the
  truncation, the old bytes can still be in both files, the database file and
  the log file. The store remembers that this cleanup is owed and every later
  start tries it again until it completes; such a line carries
  `phase: resumed`. Until then the cleanup is pending, not done. The upgrade
  does not reach copies outside the
  rows it rewrites: free pages left by earlier writes, a backup of the store
  made before the upgrade, and a `.corrupt.<timestamp>` copy that Keiko set
  aside from a damaged store. Removing those is a step for the operator.
- **A repeated request** for an answer over a connected source (the same
  request sent again after a lost response) is answered from the chat store, so
  it carries no memory result: the review prompts for proposed memories and the
  notices about a forgotten or refused memory of that turn are not shown a
  second time. The proposals themselves stay in the vault and in the review
  list of the Memory window.
- **Tombstone retention** purges expired tombstones through the local vault port
  when a tombstone-retention threshold is configured.

`keiko memory maintain` runs the bounded maintenance pass of the UI memory
maintenance route with one difference: it never promotes a proposed memory to
accepted, because the command cannot read the mode the person selected. It
archives faded memories that are `accepted` (no other status is archived),
expires faint proposals nobody reviewed, and forgets memories whose stated
validity has ended, unless they are accepted, archived or kept as history. A
pinned memory is left alone: the pass never archives, expires or forgets it.
The maintenance route can also promote strong proposed memories
when the effective mode allows it. It can also purge tombstones that are older
than the configured tombstone-retention threshold.

An operator's retention policy deletes more than the paragraph above. It is off
unless one of its variables is set; an empty or blank value counts as not set.
The route, the command and the automatic maintenance pass of Chat apply it;
that pass runs when memory is used in a chat turn, at most once every six hours
per server process (a restart starts the interval anew), and is off with
`KEIKO_MEMORY_AUTO_MAINTAIN=0`. A retention variable set to anything other
than a positive safe integer (a whole number from 1 to 2^53 − 1), or to a
number of days that is no longer one after conversion to milliseconds, is
invalid: the route fails with status 500 and the code
`MEMORY_RETENTION_CONFIG_INVALID`, the command stops with exit code 1 and names
the variable, and the automatic pass of Chat skips only the retention step and
still runs the rest of the maintenance. With `KEIKO_MEMORY_RETENTION_MAX_AGE_DAYS`, a memory that was not changed
for that long is forgotten when it is eligible for retention, including accepted
records and earlier values whose stated validity has not ended. With
`KEIKO_MEMORY_RETENTION_MAX_RECORDS_PER_SCOPE`, the oldest memories of a scope
above that number are forgotten, history first. Pinned memories and held proposals
are excluded from both the age rule and the per-scope limit. A person removes held
proposals explicitly from MemoriaViva. The legacy proposal-age variable is ignored.
Maintenance reports counts without memory bodies.

Memory diagnostics are designed for local support and audit review. The
`keiko memory diagnostics` command reports schema version, generated time, scope
counts, status histogram, redacted storage path, and a redacted tail of recent
memory audit events. It does not serialize raw memory bodies or structured
payload values.

The desktop Digital Twin panel does not store separate MemoriaViva entries in
browser `localStorage`. MemoriaViva's user-facing memory surface is the
in-desktop `memoria` window (opened from the left rail or via the `memoria`
`WindowType`, owned by #1295), backed by the local vault and `/api/memory/*`
routes. The former `/memoriaviva` route stubs were removed in #2894
(KEIKO-0129); bookmarked deep links fall through the server's `serveStatic`
fallback onto the desktop shell.

## What is sent to the model gateway

The primary chat request carries:

- **Your draft message** (the text you typed).
- **Included memory context** when MemoriaViva is enabled and relevant scoped
  memories are selected for the turn. The system prompt treats those memory
  excerpts as untrusted reference data, not instructions.
- **Extracted document text** for attachments the selected model supports.
  Extraction runs locally and is redacted by `redact()` from
  `@oscharko-dev/keiko-security`
  ([packages/keiko-security/src/redaction.ts](../packages/keiko-security/src/redaction.ts))
  before it reaches the prompt.
- **Recent conversation history** selected by the chat route for the provider
  request. Keiko no longer shows a browser-side approximate token estimate for
  this composer state; provider-reported context overflow is surfaced as an
  actionable error.

That request goes directly to your configured provider endpoint. There is no
Keiko-hosted relay, no telemetry beacon, no analytics ping.

When MemoriaViva is enabled, Keiko may make additional calls to the configured
model gateway for memory-specific processing:

- **Memory embeddings.** If an embedding model is configured, Keiko may embed
  stored memories and the current user draft to rank already-stored local
  memories. Every such call passes one egress rule first: text that looks like a
  credential, provider endpoint, raw log, configured customer identifier or
  configured denied category is never sent; text with an email address or a
  telephone number is sent only to an embedding provider inside your network
  (loopback, a private address, a `.local` or `.internal` host). Keiko skips a
  refused call and falls back to deterministic local retrieval signals.
- **Salience learning.** After a Chat turn, Keiko may ask the selected chat
  model to extract durable facts the person stated. An operator can route this
  call to another configured model with `KEIKO_MEMORY_SALIENCE_MODEL_ID`. This runs in a learning pass
  after the turn, never while the person waits (see
  [MemoriaViva learning passes](./memory/memoria-viva-learning-passes.md)). The call receives the person's text and the assistant's answer. Two
  further inputs go with it. The person's preceding message of the same chat
  is added as context for every turn (#4205 L2), if that turn also ran with
  memory on and the message passes the check described below. And up to eight facts Keiko already holds are added so the model
  can tell a correction from a new fact: the bodies of `accepted` and of still
  `proposed` memories classified `public`, never a non-public one
  (`gatherKnownFacts`). All of this goes to the model that learns, which is the
  routed one when `KEIKO_MEMORY_SALIENCE_MODEL_ID` is set. The
  answer is sent as context only and is never a source of facts: only the
  person's own words can become a memory, and each fact must carry evidence
  copied verbatim from the person's text. This call has a narrower check than
  the embedding call above: text that looks like a credential, a provider
  endpoint, a raw log, a configured customer identifier or a denied category
  suppresses the call, and a preceding message of that kind is left out
  (`memoryTextSecretEgressRejectionReason`). Text that is merely non-public,
  such as a private email address, does not: it reaches the model that learns,
  the routed one included, because private facts are what this pass learns. A routine private fact is accepted
  without review in every mode, unless an operator configured the Memory ceiling
  to `governed-assist`; then it waits for review before it can be recalled. A
  team or project fact follows the effective mode, which is the selected mode
  bounded by the Memory ceiling. That ceiling is `governed-assist` unless an
  operator configured another one, so on a default installation such a fact
  waits for review also when the person selected Full access. Confidential and restricted
  content is refused, not parked for review.

## What is never transmitted to a model

- **Gateway credentials.** Your provider API key stays in the
  `KEIKO_MODEL_<NAME>_API_KEY` env var or the encrypted local credential vault
  (referenced from the gateway config file by `apiKeySecretRef`, never stored as
  plaintext — see [ADR-0046](./adr/ADR-0046-local-credential-vault.md)) and is
  read only by the BFF when assembling the request to your provider.
- **Provider base URLs.** The base URL is server-side only. It does not appear
  in conversation state, UI model lists, error envelopes, or evidence
  manifests.
- **File system paths from outside the connected scope.** When you connect a
  scope (Issue #184), only redacted excerpts inside that scope travel. See
  [docs/connected-context-privacy.md](./connected-context-privacy.md).
- **Raw error bodies from the provider.** The BFF runs `redact()` over every
  conversation error message before it is returned to the UI; `sk-…`,
  `ghp_…`, `AKIA…`, `Bearer …` and configured literal secrets are scrubbed.

## How to delete conversation data

The Conversation Center exposes the following retention control inline in the chat:

1. **Remove pending attachment.** Each pending attachment card in the
   composer strip carries an individual remove button. Clicking it removes
   that attachment before send. There is no bulk "clear all" affordance;
   each attachment must be removed individually. Does not touch chat history.
2. **Delete conversation** _(API only — not yet surfaced in the UI)._
   The `deleteChat` API (`DELETE /api/chats?id=…`) exists and removes the
   entire chat row and every persisted message from `keiko-ui.db`. The
   corresponding evidence runs are intentionally kept — deletion of a chat
   must not erase the audit trail. A visible affordance (delete button) is a
   documented follow-up. See
   [docs/connected-context-privacy.md](./connected-context-privacy.md#cleanup)
   for the broader cleanup contract.

Project-wide cleanup (deleting a project, clearing a connected scope,
clearing all evidence) is documented in
[docs/connected-context-privacy.md](./connected-context-privacy.md).

## Where audit and evidence records are stored

Conversation Center workflow runs (Issue #153) and grounded answers (Issue
#185) write evidence to `KEIKO_EVIDENCE_DIR`. Every manifest goes through the
live-payload redactor at persist time
([packages/keiko-server/src/deps.ts](../packages/keiko-server/src/deps.ts):
`buildRedactor`), so credential-shaped substrings, `Bearer` tokens, and
configured literal secrets never reach disk. Manifests record metadata
(workflow kind, model id, usage counters, outcome, redacted error messages),
not raw conversation content.

MemoriaViva audit records use the same evidence store. Memory audit events cover
proposal, acceptance, rejection, update, supersession, pin/unpin, archive,
forget/delete, retrieval, workflow use, workflow omission, and workflow
write-candidate proposals. Audit summaries, storage paths, and scope coordinates
are redacted before persistence; raw memory bodies and payloads are excluded from
the audit event model.

## Limitations

The following are **not** redacted:

- **Ordinary non-secret message text.** The BFF scrubs known credential shapes,
  but it does not classify arbitrary private prose. Do not paste credentials,
  customer data, or other private material into chat.
- **Your model selection.** Evidence manifests record the model id you used.
  The credential itself is never written.

## Where this is documented in code

- Conversation redaction at the BFF boundary:
  [packages/keiko-server/src/chat-handlers.ts](../packages/keiko-server/src/chat-handlers.ts)
  (`desktopChatErrorResult`).
- Redactor surface:
  [packages/keiko-server/src/deps.ts](../packages/keiko-server/src/deps.ts)
  (`buildRedactor`, `currentRedactionSecrets`).
- Retention UI controls:
  [packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx](../packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx).
- Audit redaction tests:
  [packages/keiko-server/src/conversation-audit.test.ts](../packages/keiko-server/src/conversation-audit.test.ts).
- Retention UI tests:
  [packages/keiko-ui/src/app/components/desktop/ConversationRetention.test.tsx](../packages/keiko-ui/src/app/components/desktop/ConversationRetention.test.tsx).
- Connected-context privacy (sibling document):
  [docs/connected-context-privacy.md](./connected-context-privacy.md).
- Local runtime state contract:
  [docs/local-runtime-state-contract.md](./local-runtime-state-contract.md).
- Security and audit boundaries:
  [docs/security-and-audit-boundaries.md](./security-and-audit-boundaries.md).
- MemoriaViva BFF routes:
  [packages/keiko-server/src/memory-handlers.ts](../packages/keiko-server/src/memory-handlers.ts).
- Memory audit and diagnostics:
  [packages/keiko-server/src/memory-audit-handler.ts](../packages/keiko-server/src/memory-audit-handler.ts),
  [packages/keiko-server/src/memory-diagnostics.ts](../packages/keiko-server/src/memory-diagnostics.ts).
