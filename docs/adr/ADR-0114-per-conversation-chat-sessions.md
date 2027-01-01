# ADR-0114: Per-conversation chat sessions for concurrent chat windows

## Status

Accepted and implemented (2026-08-14).

## Context

The desktop canvas originally supported exactly one chat window. `WindowsRegistry` pinned
`chat` as `singleton: true`, and `workspaceActions.add()` replaced the existing window's
conversation when a second chat was opened. Before this decision, all window hosts consumed one
application-wide session:

- `AppShell` called `useChatSession()` once and shared that instance with every chat window through
  `ChatSessionProvider`. Conversation selection, messages, streaming state, and cancellation were
  therefore mutable state in the same shared instance.
- Issue #152 pinned the invariant "opening a different chat must abort any in-flight
  send so a late response from the prior chat never lands here" — correct for one shared
  slot, and exactly what makes a second concurrent conversation impossible.
- Every mounted `ChatWindowSessionHost` would have competed to retarget that shared session; two
  differently bound hosts would have caused ping-pong aborts, which is why the registry previously
  forbade the second window.

Users ask for several conversations side by side — the canvas product promise ("open
many windows, many streams") already holds for agent runs, terminals, and containers,
and chat is the visible exception.

### Existing surfaces inspected (reuse, not rebuild)

- `context/ChatSessionContext.tsx` already slices the session into **actions**,
  **catalog** (projects/chats/models/activeChat — GEN-PERF-CHAT-002), **activity**, and,
  since GEN-PERF-CHAT-014, a dedicated **streaming** slice plus a settled composer slice
  (`useChatSessionComposer`). The catalog slice is precisely the "thin shared catalog"
  this ADR keeps global; the streaming slice demonstrates the per-concern subscription
  discipline the per-conversation store needs.
- `packages/keiko-server/src/chat-stream-handlers.ts` (GEN-PERF-CHATSTREAM-001) already
  bulkheads concurrent chat SSE streams (default 16, env `KEIKO_CHAT_MAX_ACTIVE_STREAMS`,
  hard cap 64) and rejects with a JSON 429 BEFORE any SSE header; the client maps that to
  `StreamingUnavailableError` and transparently degrades to the buffered
  `/api/desktop/chat` path. The server side is therefore N-stream-capable today; chat
  persistence (`store.createMessage`/`listMessages`) is already keyed by `chatId`.
- `lib/api.ts` `sharedFetchChatMessages` already dedupes message fetches per `chatId`;
  module-level shared stores with subscription/ref-count discipline exist as precedent
  (`sharedEventSource.ts`, `useSSE.ts` subscriber registry).
- Window↔chat binding already rides `cfg.chatId` (persisted), with a per-chatId dedupe in
  `workspaceActions.add()` (open-again focuses the existing window).
- Voice: `useRealtimeVoice` and the composer voice affordances hold process-exclusive
  resources (microphone, one realtime session) inside the single composer instance.

## Decision

Use **one isolated chat-session instance per mounted chat window**, while retaining the existing
application session for global catalog and shell consumers — one conversation per window, N
windows.

1. **D1 — Conversation state ownership.** Every `ChatWindowSessionHost` mounts its own
   `useChatSession({ autoCreate: false })` and nested `ChatSessionProvider`. Messages, streaming
   assistant deltas, send status and abort controller, draft, attachments, errors, grounded and
   retrieval results, and latest memory therefore belong to that window instance. Unmounting a
   window aborts and disposes only that instance. Cold bootstrap requests and chat-mutation
   notifications remain shared and ref-counted, avoiding N identical network bootstraps while
   preserving per-window mutable state.
   A shared window's accepted creation identity also reaches the server. The existing private
   UiStore atomically binds that opaque identity and project to one conversation (schema 46),
   so independent browser coordinators and delivery retries cannot create duplicate conversations.
   Retries retain the accepted identity; an explicit new conversation receives a new identity.
   Legacy unbound windows use their stable window identity. Changed creation parameters conflict,
   while an omitted model remains an automatic choice independent of later default election.
   Project aliases resolve through the existing read-only workspace root/manifest index to the
   original registered project path before durable replay and accepted persistence. Filesystem
   canonical spelling alone does not replace that stored project identity. A denied fresh request
   does not register or update a project. Existing project names survive alias-based creation.
   A registered requested path and its mapped stored path must still resolve to their recorded root
   reference. Chat and project registration share this read-only check. Missing or retargeted stored
   aliases fail closed with `PROJECT_IDENTITY_CHANGED` before replay or project mutation and require
   explicit reconnect; they cannot redirect a new conversation to another physical root. This coherence
   check grants no governed root authority and does not require a durable-object identity for
   ordinary model-only chat. Existing creation-intent and workspace-root denial events record closed
   refusal reasons under the request correlation.
   V15 intentionally leaves older projects without workspace membership. Ordinary Chat preserves
   their exact existing lexical project identity, including when another registered root reaches
   the same directory; it neither redirects their history nor creates membership or trust. Explicit
   project registration retains its existing canonical registration and metadata migration behavior.
   Recovery returns the originally accepted conversation before current model admission. After an
   asynchronous readiness join, it rechecks durable acceptance and parameter conflicts before new
   model admission; a concurrent acceptance does not become a new request. Genuinely new requests
   still require the unchanged model guards. An explicit model remains part of the intent,
   and deletion retains a tombstone rather than resurrecting a conversation. This identity grants
   no browser session, project access or draft authority. The existing Activity Log records only
   the closed creation decision, completeness and loss state under the request correlation.
   Pending window snapshots preserve the same closed, secret-checked creation reference across
   independently connected browsers. Generating a persistable reference uses bounded secure
   draws; exhaustion fails before window creation and records a body-free client diagnostic.
   The same pending snapshot retains the originating automatic/explicit model choice. Independent
   hosts forward that choice through the existing creation owner; local catalog changes cannot
   change its meaning. A new incomplete or unsafe snapshot stays visibly blocked, with no legacy
   election fallback. Accepted bindings clear pending identity and selection together. Legacy calls
   retain their local readiness refusal; captured requests use the existing backend replay before
   fresh admission, which retains its original model and authority checks.
   A paired Git window keeps the author's uncommitted summary and description together in one
   private revision. Git status supplies an opaque owner for the verified checkout. Each read and
   save verifies membership again and requires the same checkout identity and paired session.
   A branch switch in place keeps the message. A replacement checkout at the same path cannot
   inherit it. The private Workbench draft table reserves a disjoint Git slot, outside all public
   window, request and review keys. Only the two fields and their revision are retained. The first
   line break separates summary from description. An unread different message requires the existing
   explicit draft choice. A generated suggestion stays bound to its live staged selection until
   edited. A successful commit clears the submitted edit through a revision-checked empty save.
   An unsuccessful commit and a later edit keep their text.

   Unsent text is additionally saved per `chatId` in the existing private UiStore (schema 44),
   through authenticated draft reads and revision-checked writes. Reload restores only that
   conversation's text; a conversation switch does not erase another conversation's saved draft.
   Concurrent tabs cannot overwrite a newer draft without resolving the stale revision. Text typed
   before the first successful read joins the saved draft at the next save when the combination
   fits the composer limits. The saved draft comes first, separated by a blank line, with every
   character of both texts preserved. Whitespace-only typing is draft content. Clearing a visible
   draft is an edit to the empty string. Erasing typing that began before the saved draft was
   read leaves that unread draft intact. If the combination exceeds the limit, the composer keeps
   both versions available through the existing draft conflict controls. While a send can still
   take the typed text back, a combination that fits is saved with both versions. The composer
   shows the typed text alone. Success leaves
   the older draft available, and failure keeps both. Browser
   storage and diagnostic evidence never contain draft text. Unconfirmed writes and transient
   attachments retain an unload warning instead of claiming durable recovery. Hidden-page and
   pagehide events additionally flush pending drafts; bounded save requests use fetch keepalive
   so an admitted write can finish across page teardown. Oversized drafts retain ordinary transport
   and the warning. This is best-effort transport, not a guarantee after forced termination, a
   pending revision conflict, or unavailable storage. The Coding Workbench composer reuses this
   same draft store, compare-and-set revision and unload flush for its unsent task and follow-up
   text (schema 60, #4271). Its key is the Workbench window id kept by the persisted workspace
   layout, so a reload while a start is in flight, or before a follow-up is sent, restores what was
   typed. Its `chat.draft.operation` lines carry `surface: "coding-workbench"`. A Workbench render
   without a window identity stays component-local. A request a turn summary offered is not the
   window's text: it has its own draft, `coding-request-<task>-<checkout digest>`, which only an
   existing saved task can own and which is deleted together with that task. After a reload it
   returns with its checkout, but not before the window's own text is known to be blank and the
   person is outside the composer. The shared BFF contract
   admits only the shell's Workbench ids (`coding` and `coding-slot-<n>`), their corresponding
   private handoff review keys and these request keys. The paired draft transaction assigns each new
   Chat handoff to the exact slot revision and commits the bound Chat source coordinates with the review. The shell saves a layout
   reference after that claim is confirmed. If the browser reloads before saving its layout
   reference, the exact slot recovers the source from its pending review. Restored layout data
   can identify an existing review and cannot initiate a claim. Adding or dismissing the review
   retires that source in the same transaction. A Workbench Close advances the observed empty or
   settled review revision in that same private store before it removes the window. An earlier
   claim keeps its review, and a Close that commits first refuses a claim from the previous
   revision. The Close preserves the composer and any settled review receipt. Closing or cutting a
   chat window waits for private draft acknowledgement and refuses unresolved conflicts or staged
   attachments. A final synchronous readiness check preserves edits made during asynchronous
   connection teardown; acknowledged unbinds still remove their corresponding visible connections.
   The existing window-local draft mutation revision also identifies Composer acknowledgements.
   Published native edits carry their returned revision through the settled session slice; a new
   external revision can therefore clear the same empty string even when React never rendered the
   intermediate native text. An exact local acknowledgement preserves newer native input, while
   an older acknowledgement cannot replace a newer revision. Conversation replacement resets that
   binding. This transient revision is separate from the server's persisted compare-and-set revision
   and carries no draft text into evidence or browser storage. External resynchronization uses the
   existing body-free Composer activity event. The Composer coalesces drawing into frames, but it
   records every edit in the draft store at once: a saved draft or a turn confirmation that arrives
   before the frame ends therefore meets the typed text and cannot replace an unsaved edit.
2. **D2 — Global shell session.** `AppShell` retains one application session for catalog, project,
   history, and shell consumers. Nested window providers shadow it for all ChatWindow descendants.
   A window never claims or mutates another window's active conversation state.
3. **D3 — Issue #152 becomes per-conversation.** "Switching this WINDOW to a different
   conversation aborts THAT conversation's in-flight send" — never a sibling window's.
   Each window session owns its late-response guard (responses land keyed by `chatId`, so a settled
   response can only ever land in its own conversation).
   Initial bootstrap, project loads, conversation selections and creation requests share one window-local navigation
   generation. Every newer intent supersedes older asynchronous success and failure, including
   within the same project or when selecting the current conversation again. An accepted creation
   still updates the catalog and returns its persisted conversation to the caller; only its stale
   selection adoption is dropped. Late results cannot replace the newer selection, messages, draft
   or error. Superseded results emit the closed `chat-navigation-superseded` activity through the
   existing Composer Activity Log operation. Project reads retain their original list correlation;
   no project path or conversation content is logged (#4418).
   A superseded bootstrap can still fill missing project/model metadata for the selected
   conversation, while keeping newer catalog results and selection state. Its loading flag always
   settles; only a current bootstrap can surface a navigation error.
   A missing Chat list is filled only for that live selected conversation's project; a bootstrap
   snapshot from another project is not imported, and a newer empty project selection stays empty.
   An acknowledged deletion clears its matching pending selection identity before an older read
   can select it again. Opening a Chat keeps existing canonical rows in that project's list and
   filters foreign rows even when its project metadata has not arrived yet.
   Each pending project read also observes acknowledged Chat mutations through the existing
   subscription until a newer navigation, unmount, or its `finally` cleanup. Its catalog reconciles only those transient upserts
   and deletions against the server snapshot; another project's upserts cannot enter it. This keeps
   a persisted superseded creation visible without selecting it, and prevents a stale snapshot from
   restoring a deleted conversation. No lasting mutation cache is introduced. A changed catalog
   emits `chat-catalog-reconciled` under the same existing activity and original list correlation.
   Acknowledged mutations also invalidate affected shared in-flight list entries, so a later reader
   cannot join a request that started before that mutation. Existing readers retain their own
   observations until settlement; their cleanup cannot evict a newer shared request.
4. **D4 — Window binding and restoration.** `chat` is not a singleton. The per-`chatId` dedupe in
   `workspaceActions.add()` stays: opening the same conversation focuses its existing window, while
   a different conversation creates a collision-safe window identity. Durable window state keeps
   `chatId`, the owning project path for ordinary history/new-chat flows, and an explicit memory
   preference. Restoration loads the owning project before the conversation and never silently
   retargets a missing binding to a sibling chat. Privacy-preserving editor handoffs continue to
   omit their originating path from window configuration.
5. **D5 — Server posture is unchanged.** GEN-PERF-CHATSTREAM-001 remains the concurrency
   governance: above the cap, sends degrade per-conversation to the buffered path (already
   wired client-side). Memory actions and grounded answers already ride per-`chatId` requests.
   The draft repair adds only a private, chat-bound text record and its monotonic revision to the
   existing UiStore; it does not admit a turn or alter the model request. Clearing a sent draft
   keeps its revision tombstone so stale clients cannot resurrect the previous text. Submission
   hides the current composer revision while the private draft waits for admission evidence.
   Stopping a fresh typed question before dispatch, including during document extraction or
   while waiting for a browser connection, removes its temporary row and restores its draft
   unless the person has edited it since. A transport abort after dispatch or a retried turn
   still needs confirmation against the stored transcript.
   The first read after Stop that shows the question in the stored transcript confirms admission.
   Canonical admission binds the observed private draft revision and the exact composer edit to
   the user row in the same store transaction. Draft reads and saves can therefore project out the
   submitted edit even when an unload save arrives after admission or before the UI reads the turn.
   A newer revision and a separately held earlier draft stay available. A failed turn releases the
   projection so its original private text can still be recovered. The binding is private and is
   never carried to the model, transcript responses or diagnostics.
   The first read also releases the draft of a chat the person has left since, by chat id and
   only while that draft is still the submitted one. Opening another chat while an answer to a
   typed question is running ends the request like Stop and follows the same rule. If that read
   fails before or while the person is away, the draft stays.
   A fresh send the server refuses before any handler sees it, for a missing browser session or
   while Keiko is still starting, is taken back in the same way and needs no lookup. A card button
   that sends its own text has no draft: in both cases only its temporary row is removed, and the
   composer keeps what the person wrote.
   If a response and its immediate lookup are both unavailable, reconnect or focus retries the
   read for the same turn. Only that revision may be cleared or restored. A completed response
   refreshes the transcript from storage, including intervening turns and regenerated messages
   committed in another tab. Newer sends and navigation invalidate a pending refresh.
   The initial Chat code owns the post-commit read and reconciles the stored turn even when
   a stale tab cannot load an optional module. After New chat, a successful history read
   takes precedence over the shorter creation page. Only a read started before creation can
   omit the new Chat merely because of timing. A later complete list that omits it stays
   authoritative unless a separate lookup finds it. If the read fails, Chat retains the known
   conversations for that project and reports the failure separately from any module error.
   The browser limits its wait for optional code to five seconds. This does not limit a model
   request or a transcript read. Diagnostics identify the module and correlation without
   recording conversation content. An unavailable error formatter leaves the local fallback
   visible. A late result cannot replace a newer notice or reopen a dismissed one.
   Both send routes reject the whole request before admission when the combined list exceeds
   16 attachments or when more than 16 document contexts arrive. The draft and staged items
   stay available for editing. The correlated rejection records only the attachment-limit reason
   and standard request status fields.
   For a final Voice transcript whose captured selection exceeds 16 files, the composer
   discloses the omission and sends the transcript without reading or consuming those files.
   The staged selection remains available for a later question (ADR-0154 D1).
   New live messages take the later of wall time and the most recent stored time in their Chat
   inside the write transaction. The existing row order breaks ties after a clock rollback.
   A response version cannot move its answer earlier. Explicit historical inserts keep their
   recorded times. History capture reports only the count of equal-time turn anchors.
   The default Chat list stays ordered by recency. Chat History walks bounded pages in descending
   insertion order, seeking below the last returned row. Edits to unread chats and deletion of that
   row cannot skip earlier conversations. The client orders the collected history by last update,
   preserving insertion order for ties. The history holds the chats of every folder the person has
   and names the folder on each row, because a session holds the chats of one folder only and a
   list built from it hides the rest. `GET /api/chats?history=1` without `projectPath` answers it;
   every other chat list still needs a folder. Chats of managed task worktrees stay out.
   A Chat shows the newest stored rows and reads the ones before them on request ("Show earlier
   messages"). `GET /api/chats/messages` answers with `earlierCursor` while rows remain before the
   page and takes it back as `before`. The page uses the same order as every other transcript read
   (stored time, then row), and a live message is never stamped before the last stored one, so a
   clock that jumped back hides nothing. When the open conversation reads its newest page again, the
   earlier rows a person loaded stay, as long as that page still reaches back to them.
   Documents share a limited part of the prompt, and the allocator alone knows which of them fitted.
   The answer carries that receipt (`documentDeliveries`), and the note under the newest answer
   lists a document without room as not included. It never infers inclusion from the request.
   A question keeps descriptors of the images sent with it: reference, name, type, size and
   checksum, never the picture (schema 114). They are stored before the model is asked, so a failed
   question keeps them too, and the conversation shows each picture while its sealed bytes live. The page that sent it
   shows its own copy until it is reloaded, for the last 24 pictures. The
   sealed image stays bound to that turn for its unchanged lifetime and is deleted when that ends
   (`chat.attachments.removed`); new uploads may displace the oldest of these retained images.
   "Regenerate" gives the model the same documents and images again. When an image is gone, or the
   session it was bound to ended, regeneration is refused with `CONVERSATION_IMAGE_UNAVAILABLE`
   before the answer model is asked. The previous answer stays; an answer to a question without its
   image would look like one to the complete question.
6. **D6 — Voice stays a process-wide singleton.** Exactly one active voice dialogue
   across all chat windows (one microphone, one realtime session), bound to the
   conversation it was started in; other windows render a "voice busy elsewhere"
   affordance instead of a second mic. Dictation/playback affordances stay per-window but
   gate on the same global session.
7. **D7 — Background windows and memory are independent.** Every open chat window streams and renders
   independently — that IS the feature. The render-cost groundwork already exists
   (GEN-PERF-CHAT-014 settled/streaming slices, GEN-PERF-CHAT-015 turn containment,
   GEN-PERF-SSE-001 batching). Memory inclusion and token budget are keyed by `chatId`; the
   MemoriaViva switch in each chat controls only that conversation. The product-wide memory
   autonomy mode remains global and monotonic, so a window cannot widen governance authority.
8. **D8 — Resource governance.** Chats have no smaller, chat-specific UI quota: the existing global
   workspace limit of 128 windows is enforced consistently by live allocation, local persistence,
   and the BFF snapshot boundary. Active concurrent streams remain governed by
   GEN-PERF-CHATSTREAM-001 (default 16, hard cap 64), with the existing buffered-request degradation.
   Idle/open windows do not consume stream slots.
9. **D9 — One page connection carries every Chat turn.** A browser keeps six HTTP/1.1 connections
   per origin. A turn used to hold one of them until its model finished, so five parallel Chats
   left the page's other requests waiting. The page now opens one stream while turns run
   (`GET /api/desktop/chat/turns`) and sends each turn as a short request naming it in
   `x-keiko-chat-page`. The turn's route runs unchanged. Its status, body and SSE frames travel on
   the page's stream, and the request itself is answered as soon as its body has arrived.
   Streamed, buffered, grounded and regenerated turns share this path (`CHAT_TURN_CARRIED_PATHS`).
   The routes are human routes: a page belongs to the app session that opened it, and an unknown
   page and one of another session are refused alike (`409 CHAT_TURN_PAGE_UNAVAILABLE`), before
   the turn starts. Only then, or while no page could be opened, does a turn use its own
   connection; a turn answered in one piece waits five seconds for the page at most. Nothing is
   ever replayed. A closed page ends its turns as a dropped connection did: the running ones stop,
   and one that waits for an approval keeps waiting. When the browser session ended, what
   already streams stops, a streamed turn that waits for an approval included, and a turn that still
   has to ask the model is refused, except a grounded one and the description of a Git change. A turn
   answered in one piece whose model call is under way and needs no further call finishes and is
   stored. A reader that leaves one turn says so (`POST /api/desktop/chat/turns/leave`) without touching the others.
   When a session ends, its closed page accepts only an explicit leave for a surviving buffered
   turn from the same renewed session identity. It takes no new turns. Its key stays reserved
   against the existing page limit until the final turn settles (#4947).
   The page closes with its last turn. `CHAT_TURN_PAGE_MAX_TURNS` bounds one page; the stream limits
   of D8 are unchanged.

## Consequences

- Positive: concurrent conversations are a first-class canvas capability. State and cancellation
  are isolated by component lifetime, the shared bootstrap avoids redundant cold-start traffic,
  and the composer/panel memo work from GEN-PERF-CHAT-014 applies per window unchanged.
- Costs/risks: per-open-conversation client memory (bounded by open windows, message-fetch dedupe,
  and existing turn-windowing); parallel token spend becomes a user
  choice (bounded by the bulkhead + buffered degradation); the D1 refactor is the risk
  concentration and is protected by the relocated GEN-PERF-CHAT-001 regression; shell surfaces
  continue to use the global catalog rather than any arbitrary window session.
- Explicitly out of scope for v1: two windows on the SAME conversation, cross-window
  drag of a running stream, and any change to the voice singleton.

## Verification

The implementation is pinned at four ownership boundaries: distinct conversations create distinct
collision-safe windows; opening the same `chatId` focuses instead of duplicating; persisted layouts
retain multiple chats plus their project and memory preference; and mounted hosts receive distinct
session providers. Memory-store tests additionally prove that inclusion/budget changes do not cross
chat IDs while autonomy-mode changes still propagate globally.

### Interrupted streamed answers

When an authorized Chat stream stops after publishing part of an answer, Chat atomically
records the redacted prefix and the user turn's terminal state. The browser replaces its
provisional interrupted answer with the saved interrupted row. The row stays outside
completed-answer context, regeneration and delivery settlement.

Before each SSE token can leave, the private Chat database appends its already
redacted text to the pending question. The optional SQLite table
`chat_answer_chunks` follows the additive answer-cut schema convention. It belongs
to the question by cascading foreign key. Settlement clears the chunks atomically
unless a terminal assistant row needs them for history. Before the pending-turn sweep, restart
recovery records an interrupted reply as failed. It never submits the question
again.

When an interrupted reply outgrows the space available, the fallback saves the
checkpointed prefix and the terminal state in one transaction. The first chunk
reserves the question's byte length plus eight SQLite pages. A state change
can temporarily require another copy of a large question before SQLite frees
the old pages. The extra pages cover the terminal rows and their indexes.
If the full write fails or startup finds pending chunks, the interrupted
assistant references the chunks under the original question. History reads
join them in order. The fallback text stays outside the full-text indexes
and model context. Deleting the question discards the chunks. A rollback preserves
the checkpoint for recovery.

A timed-out browser stops receiving frames at once. A plain answer already
streaming for an admitted canonical turn may finish directly into the private
history. The page reads history with fresh authority and follows
the exact pending turn through completion. Restoring a session resumes a refused
read in the focused window. It never resends the question. No attempt,
tool use or memory action acquires authority this way. An incomplete stream
keeps only the published text. A clock rollback ends a bound session and retains
the evidence of its reader. Signing out or withdrawing approval extinguishes
that evidence even when the session had expired. An interrupted turn with no
published text retains its existing cancellation or failure behavior.
