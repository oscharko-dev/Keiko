# Jira Chat AC9 evidence — #4287 / #4288

Base: `2fff8e18391f7e1163d5a84d5570c1d0c90e660f`. Evidence is hermetic: UI
components and the production-composed browser fixture use synthetic local Jira/model
transports; they use no actual Jira lab, model or GPU. Vitest runs only in the Linux
gates container with `KEIKO_OS_KEYCHAIN=off`.

“No raw keys” means no product translation keys, tool aliases, request JSON, unresolved
placeholders or raw built-in field labels. Jira issue keys, exact unnamed custom-field
identifiers and Jira-provided names remain meaningful identity/content and are preserved.
Complete ordinary reads intentionally leave their content to the assistant answer and
the progress pipeline; partial reads retain a readable result card.

| AC9 clause                                                                   | Owning code                                                                                                                                                                                                                                                                                                               | Existing proof                                                                                                                                                                                                                                                                                                                                                       | Gap closed / new proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Verdict                                                                              |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Read cards are readable in EN/DE and accessible                              | [JiraChatTools.tsx:526](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.tsx#L526); [jira-tool-presentation.ts:222](../../packages/keiko-ui/src/app/components/desktop/jira-tool-presentation.ts#L222)                                                                                                    | [JiraChatTools.results.test.tsx:350](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.results.test.tsx#L350) covers EN/DE saved result names, counts, links and axe; [JiraChatTools.progress.test.tsx:300](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.progress.test.tsx#L300) covers EN/DE requirements read progress and axe. | [JiraChatTools.ac9.test.tsx:210](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L210) adds one explicit card-family matrix in both locales, with expected human wording, no untranslated keys/aliases/JSON and axe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Supported for the requested card families.                                           |
| Write receipts render readable EN/DE and axe-clean                           | [JiraChatTools.tsx:526](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.tsx#L526)                                                                                                                                                                                                                        | [JiraChatTools.results.test.tsx:350](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.results.test.tsx#L350) covers serialized write results and axe.                                                                                                                                                                                                | [JiraChatTools.ac9.test.tsx:210](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L210) explicitly includes write receipt, draft receipt and batch receipt in each locale.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Supported.                                                                           |
| Exact approval card renders readable EN/DE and axe-clean                     | [jiraNames.tsx:92](../../packages/keiko-ui/src/app/components/desktop/jiraNames.tsx#L92); [jira-standard-field-label.ts:4](../../packages/keiko-ui/src/app/components/desktop/jira-standard-field-label.ts#L4); [JiraDraftPreview.tsx:84](../../packages/keiko-ui/src/app/components/desktop/JiraDraftPreview.tsx#L84)    | [JiraWriteApproval.readable.test.tsx:83](../../packages/keiko-ui/src/app/components/desktop/JiraWriteApproval.readable.test.tsx#L83) covers typed changes in both locales with axe and no JSON.                                                                                                                                                                      | **False before this fix:** absent prior Jira metadata, built-in `summary` and `description` appeared as raw labels. [JiraChatTools.ac9.test.tsx:226](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L226) fails on those raw labels in EN/DE before the fix. The owning name resolver now supplies localized fallback labels while retaining the exact field/value. [jira-standard-field-label.test.ts:30](../../packages/keiko-ui/src/app/components/desktop/jira-standard-field-label.test.ts#L30) checks all 19 built-ins in both locales and unknown/prototype-name identity. [JiraChatTools.ac9.test.tsx:250](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L250) preserves Jira-provided wording/custom IDs. | Fixed at the shared label owner, including edit and backlog approval.                |
| Report card renders readable EN/DE and axe-clean                             | [JiraReportCard.tsx:186](../../packages/keiko-ui/src/app/components/desktop/JiraReportCard.tsx#L186); [jira-report-view.ts:120](../../packages/keiko-ui/src/app/components/desktop/jira-report-view.ts#L120)                                                                                                              | [JiraReportCard.test.tsx:178](../../packages/keiko-ui/src/app/components/desktop/JiraReportCard.test.tsx#L178) covers English report figures and axe; [:82](../../packages/keiko-ui/src/app/components/desktop/JiraReportCard.test.tsx#L82) covers estimate identity through serialization.                                                                          | [JiraChatTools.ac9.test.tsx:210](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L210) adds explicit German report completion/progress labels and axe alongside English.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Supported.                                                                           |
| Completed receipt survives page reload identically from persisted Chat state | [JiraChatTools.tsx:526](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.tsx#L526); [store/chatToolTranscript.ts:1100](../../packages/keiko-server/src/store/chatToolTranscript.ts#L1100)                                                                                                                 | Existing component-level EN/DE serialization proof above; browser fixture persisted write outcome was already checked.                                                                                                                                                                                                                                               | [jira-chat-4081.spec.ts:19](../../tests/e2e/jira-chat-4081.spec.ts#L19) now compares actual receipt text before/after `page.reload()` and keeps native write/confirmation counts at one. [jira-chat-4081-accessibility.ts:407](../../tests/e2e/support/jira-chat-4081-accessibility.ts#L407) adds actual pending/completed reload in both EN/DE journeys. [JiraChatTools.ac9.test.tsx:283](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L283) separately compares full component DOM, normalizing only mount-generated IDs and their reference graph.                                                                                                                                                                                            | Browser execution recorded below; serialization alone is not claimed as page reload. |
| Pending approval survives reload and cannot execute twice                    | [useJiraDecision.ts:40](../../packages/keiko-ui/src/app/components/desktop/useJiraDecision.ts#L40); [JiraWriteApproval.tsx:301](../../packages/keiko-ui/src/app/components/desktop/JiraWriteApproval.tsx#L301); [chatWriteApprovalRoutes.ts:36](../../packages/keiko-server/src/atlassian/chatWriteApprovalRoutes.ts#L36) | Existing decision tests cover verification and uncertain-decision blocking. Browser approval path already checked exact change before native dispatch.                                                                                                                                                                                                               | [JiraChatTools.ac9.test.tsx:303](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.ac9.test.tsx#L303) re-observes saved pending state without dispatch, permits only one double-click decision, and lets server `claimed` outrank stale persisted pending state on a fresh mount. [jira-chat-4081.spec.ts:19](../../tests/e2e/jira-chat-4081.spec.ts#L19) checks native writes remain zero across pending reload, then one after approval; replaying the same decision after completed reload returns 409 and cannot add a native write.                                                                                                                                                                                                                           | Client and production server proof are separate.                                     |
| Draft/batch state survives page reload identically                           | [JiraProgressCards.tsx:55](../../packages/keiko-ui/src/app/components/desktop/JiraProgressCards.tsx#L55); [store/chatToolTranscript.ts:646](../../packages/keiko-server/src/store/chatToolTranscript.ts#L646)                                                                                                             | [JiraChatTools.progress.test.tsx:247](../../packages/keiko-ui/src/app/components/desktop/JiraChatTools.progress.test.tsx#L247) recovers a batch from settled result counts; the existing deadline browser journey already reloads accepted-but-unconfirmed draft progress.                                                                                           | [jira-chat-4081.spec.ts:208](../../tests/e2e/jira-chat-4081.spec.ts#L208) uses real persisted `jira_draft_batch` progress in both locales: unchanged stopped progress text, exact stored messages and all dispatch counters across reload. The fixture seeds through production store admission/transcript APIs, not browser local storage or a mocked history response. [:512](../../tests/e2e/jira-chat-4081.spec.ts#L512) adds actual draft approval text equality before dispatch; [:465](../../tests/e2e/jira-chat-4081.spec.ts#L465) strengthens interrupted multi-issue write receipt text equality.                                                                                                                                                                       | Covers batch construction state and issue-creation batch receipts distinctly.        |

## Pending approval lifetime and explicit Stop

The browser run exposed a false claim: reloading a pending approval revoked it. The original
request-close cancellation reached the tool wait and changed the saved approval to `revoked`.
Component serialization alone did not prove this lifetime. The original browser run recorded
`5 failed | 20 passed`; four failures reached revoked approvals, while the fifth was a test
measurement mismatch between `innerText` and `textContent`. Reload comparisons now use exact
`innerText` before and after, with no whitespace normalization.

The product fix keeps the original admitted worker only for an opted-in canonical text-Chat request whose exact pending
review was observed by the original live app session. Observation grants no action and renews no
expiry. The original authority, binding, action digest and one-use approval remain authoritative.
Transport detachment stops SSE delivery; it does not resend a model turn or a native operation.
Explicit Stop cancels the exact canonical turn through an authenticated endpoint, but only for a
turn that visibly awaits the human's decision. Every other in-flight send, including a send the
server has not yet accepted, stops immediately by aborting its transport; the server then ends the
request because nothing was observed (`Streaming.test.tsx` pins this, and a review audit found the
earlier "every send waits for an acknowledgement" behaviour to be a regression). The endpoint
answers every authenticated caller with HTTP 200 and `cancelled`, true only when the caller may
steer a still-running worker (ADR-0141, "Retained Chat reviews and a returning person", 2026-12-24).
An unknown chat, absent turn, settled turn or a turn another connected session holds all answer
`cancelled: false`; the browser then reads the saved turn and does not call a restored turn cancelled while it still waits (unless the recovery module cannot load). A
missing or invalid session keeps the existence-concealing 404, and a failed request stays an
unconfirmed Stop. Held-worker timers are unreferenced and cleared on Stop, expiry and session end.
Unleased requests preserve their existing disconnect cancellation.

Server restart recovery: the held worker lives only in memory. Opening the UI database fails every
persisted pending canonical turn (`recoverInterruptedClientTurns`; `db.test.ts` proves it), so a
restored review is observed as a terminal turn after a restart. The browser observation also has a
hard guard: poll spacing grows from one second to ten seconds and ends after 120 attempts
(about 13.75 minutes, longer than the 10 minute approval lifetime), reporting one body-free client
diagnostic.

| Boundary                                                                                                             | Owning code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hermetic proof                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retain only the observed exact pending approval, with its original deadline                                          | [chat-approval-continuation.ts:24](../../packages/keiko-server/src/chat-approval-continuation.ts#L24), [request-cancellation.ts:45](../../packages/keiko-server/src/request-cancellation.ts#L45)                                                                                                                                                                                                                                                                                                                                    | [jiraChatToolTurn.test.ts:2419](../../packages/keiko-server/src/atlassian/jiraChatToolTurn.test.ts#L2419) rejects retention based on an earlier approval; [jiraChatToolTurn.test.ts:2462](../../packages/keiko-server/src/atlassian/jiraChatToolTurn.test.ts#L2462) pins the original expiry; the following cases prove one native write, replay refusal, explicit Stop and revoked-session refusal.                                                     |
| Recheck the original session and any other session that decided, after current-state observations and before effects | [chat-approval-continuation-state.ts:142](../../packages/keiko-server/src/chat-approval-continuation-state.ts#L142), [jiraChatCatalogWrite.ts:72](../../packages/keiko-server/src/atlassian/jiraChatCatalogWrite.ts#L72), [jiraChatCatalogConsumer.ts:337](../../packages/keiko-server/src/atlassian/jiraChatCatalogConsumer.ts#L337), [chat-tool-sources.ts:247](../../packages/keiko-server/src/chat-tool-sources.ts#L247), [chatConsentRouteOwner.ts:68](../../packages/keiko-server/src/atlassian/chatConsentRouteOwner.ts#L68) | [chat-tool-sources.continuation.test.ts:337](../../packages/keiko-server/src/chat-tool-sources.continuation.test.ts#L337): 18 cases include native read/write, mixed-source effects, decision ownership, callback-induced revocation and positive one-use controls.                                                                                                                                                                                      |
| Observe the restored canonical turn and its saved assistant answer without resending                                 | [useRestoredToolTurn.ts:12](../../packages/keiko-ui/src/app/components/desktop/hooks/useRestoredToolTurn.ts#L12), [useChatSession.ts:3768](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.ts#L3768)                                                                                                                                                                                                                                                                                                        | [useChatSession.test.tsx:1681](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.test.tsx#L1681) covers persisted receipts/answers, exact Stop, unconfirmed Stop and retry, late Chat-switch observations and Stop before the approval frame; [useRestoredToolTurn.test.tsx:70](../../packages/keiko-ui/src/app/components/desktop/hooks/useRestoredToolTurn.test.tsx#L70) covers the recent-window fallback and observer cleanup. |
| Preserve explicit Stop after reload                                                                                  | [chat-approval-continuation.ts:214](../../packages/keiko-server/src/chat-approval-continuation.ts#L214), [api.ts:1489](../../packages/keiko-ui/src/lib/api.ts#L1489)                                                                                                                                                                                                                                                                                                                                                                | [jira-chat-4081.spec.ts:87](../../tests/e2e/jira-chat-4081.spec.ts#L87) checks persisted cancellation, old-approval replay refusal, zero writes and a fresh read.                                                                                                                                                                                                                                                                                        |
| Emit body-free lifetime evidence even if the activity sink fails                                                     | [chat-approval-continuation-state.ts:70](../../packages/keiko-server/src/chat-approval-continuation-state.ts#L70)                                                                                                                                                                                                                                                                                                                                                                                                                   | [chat-approval-continuation-state.test.ts:13](../../packages/keiko-server/src/chat-approval-continuation-state.test.ts#L13) proves cancellation survives a failing sink and diagnostics retain frames/cause classes without content. The registered operation carries only phase, active count, canonical turn digest and, for a take-over, a session digest.                                                                                            |

The first integrated browser run of the new guard exposed a second boundary mismatch: the
existing path-scoped app-session cookies did not reach the approval observation endpoint.
The guard correctly refused that request. The canonical cookie serializer now projects the same
existing proof only at `/api/atlassian-connectors/chat-write-approval`, and the canonical sign-out
inventory clears it. A cookie Path is a prefix and the approval id is the last route segment, so
the Chat review routes (`GET`/`POST /api/atlassian-connectors/chat-write-approval/:approvalId`) were
moved out of the generic `action-approvals` family: the browser now sends the cookie to exactly
those two routes and never to the generic list, get, approve and reject routes
(`chatWriteApprovalCookieScope.test.ts` derives this from the live route table, and
`chatWriteApprovalRoutes.test.ts` proves those routes never consult the session). Cookie tests pin
HttpOnly, SameSite=Strict, bearer identity and the path. The broad `/api` projection remains
retired. ADR-0141 records this projection.

Additional valid failing-first runs cover request retention (one failure), session currency
(six failures), standalone read currency (two), decision validation ordering (one), native/mixed
observer races (four), and the injected activity-sink failure (one). UI failing-first cases cover
the lease header, restored observation and Stop; subsequent cases exposed missing terminal answers,
late-owner pollution, a missing window fallback, Stop before local approval and unavailable retry.
Currency, observer-race, GET-only observation, Voice and later Stop regressions ran against
intermediate continuation implementations; they are not additional defects asserted against the
assigned base. Import/fixture setup failures are excluded from these regression proofs. Their final combined
results are reported below after execution.

## Failure-first proof and execution

The new EN/DE pending-approval assertions ran against unchanged product code first:
`2 failed | 18 passed (20)`; both failures identified the rendered raw `summary` label.
The initial fixture used a distant expiry that overflowed Node's timer range; that fixture
error was corrected before the valid regression run and is **not** counted as product RED.
The production fix retains field IDs and exact values internally, localizes built-in
fallback labels, and preserves observed Jira labels/unknown custom IDs. Existing field
identity pins were strengthened to require the readable label and the unchanged value/custom ID.

The new helper's inherited-property guard is verified separately against an intentionally
unguarded intermediate implementation; this is an introduced implementation defect,
not a claim that the base already contained that helper.

The label change emits bounded `fieldCount` and `localizedCount` through the existing
client diagnostic transport into the typed routine
[`client.jira-fields.presented` operation](../../packages/keiko-server/src/client-jira-fields-log.ts#L9).
It carries no field names, IDs, values, issue content or credentials. It uses the routine
budget and state lifecycle; successful rendering must not create a failure incident or
consume the failure budget. The transport/server regressions at
[install-client-diagnostics.test.ts:1769](../../packages/keiko-ui/src/lib/install-client-diagnostics.test.ts#L1769),
[client-diagnostics-routes.test.ts:4149](../../packages/keiko-server/src/client-diagnostics-routes.test.ts#L4149)
and [:4211](../../packages/keiko-server/src/client-diagnostics-routes.test.ts#L4211)
were run RED before their transport fix (one UI and two server failures). Catalogs are
regenerated only by the repository generator.

The remaining card-matrix cases establish missing evidence and are positive controls.
They are not presented as failing-first product fixes; the continuation regressions above are separate.

The targeted Linux run passed **156 tests in 6 files** (10.45 seconds):

```text
vitest run JiraChatTools.ac9.test.tsx jira-standard-field-label.test.ts
  jiraNames.test.tsx JiraWriteApproval.test.tsx JiraChatTools.progress.test.tsx
  JiraReportCard.test.tsx --maxWorkers=1 --no-file-parallelism
Test Files  6 passed (6)
Tests       156 passed (156)
```

The new card suite contributes 22 cases and the built-in/identity suite contributes 50.
The deliberately unguarded intermediate helper produced `6 failed | 44 passed (50)`;
after restoring the own-property guard, all 50 passed in the combined GREEN run above.
Scoped ESLint with `--max-warnings=0` and Prettier passed on the touched UI/E2E files.

The final source-frozen Linux runs completed as follows. Every Vitest process used
`KEIKO_OS_KEYCHAIN=off`; no host Vitest or live Jira/model transport was used.

| Executed check                                                                                          | Actual output                                                                                                                          |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Affected backend/report regression, including all four transports and fresh authority guards            | `10 passed` files, `536 passed` tests; `211.44s`                                                                                       |
| Complete `useChatSession.test.tsx` regression                                                           | `247 passed`; `30.47s`                                                                                                                 |
| Targeted UI coverage: Streaming, bound Jira names, readable approvals, unchanged CandidatesPane axe     | `4 passed` files, `219 passed` tests; `14.22s`                                                                                         |
| `npm run test:coverage:ui -- --maxWorkers=2`                                                            | `730 passed` files, `14400 passed`, `1 skipped`; `480.03s`; statements `92.27%`, branches `86.34%`, functions `93.83%`, lines `94.80%` |
| Complete Jira browser suite, including EN/DE reload, explicit Stop, Knowledge draft and persisted batch | `26 passed (2.3m)`                                                                                                                     |
| Original update-UI evidence producer, with Liberation fonts and `--init`                                | `9 passed (1.6m)`; all 17 artifacts regenerated and all 14 captures visually inspected                                                 |
| `npm run typecheck`; UI typecheck and strict ESLint; touched non-UI ESLint                              | Passed; ESLint used `--max-warnings=0`                                                                                                 |
| `npm run check:e2e-suite-wiring`                                                                        | Passed; retained spec routes are mounted and this suite is reachable                                                                   |
| `npm run generate:op-catalog`                                                                           | `706/706` proofs, `30/30` scenarios; zero name/typed-registry violations                                                               |
| `npm run check:activity-log`                                                                            | `7 checks` passed over the full inventory; `137.9s`, including error observability and both architecture gates                         |
| `npm run check:package-surface:assembled`                                                               | Passed; `8891 files`, production static UI present                                                                                     |
| `npm run check:editor-release-evidence`                                                                 | Passed against the actual build; B1 zero editor markers, B2 `1010.7 KiB`, B3 `108.3 KiB`                                               |
| `npm run check:update-ui-evidence`                                                                      | Passed with the original producer's regenerated artifacts                                                                              |
| Touched-file Prettier                                                                                   | All 68 touched text files passed                                                                                                       |
| `npm run gates:sonar -- --base 2fff8e183`                                                               | Passed; no unresolved finding on changed files                                                                                         |

The first full UI coverage run had `14 failed / 14386 passed / 1 skipped`: three obsolete raw-label
expectations, missing/early authenticated Stop acknowledgements, cascading unused mock responses,
and one unchanged CandidatesPane axe timeout followed by two busy-axe errors. The localized-label
pins now also reject raw labels and preserve values/foreign-metadata isolation. Stop fixtures now
prove the live state before an exact-target acknowledgement and retain all cancelled/replacement
outcome assertions afterward. The unchanged axe suite passed under targeted coverage, and the
complete 730-file run above passed without increasing any timeout or weakening an assertion.
These fixture corrections are not additional base product-defect claims. The existing single
skipped case is in unchanged `packages/keiko-ui/src/lib/memory-api.test.ts`. The final Sonar run and touched-file Prettier check also passed;
their actual results appear above.

## Regression provenance

The first two rows demonstrate defects on the assigned base. Later rows distinguish hardening
of the newly introduced implementation from additional defects in that base. Positive evidence
matrix cases need no fabricated RED result; import and fixture-construction failures are excluded.

| Regression / owning test                                                                                                   | First valid RED                                                                                                                           | Completed GREEN proof                                                                 |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| EN/DE built-in approval labels — `JiraChatTools.ac9.test.tsx`                                                              | `2 failed / 18 passed` on unchanged product                                                                                               | 22 card cases and 50 field-identity cases in the 156-test run; full UI coverage above |
| Actual pending page reload — `jira-chat-4081.spec.ts`                                                                      | Four revoked-review failures; fifth browser failure was an excluded text-measurement mismatch                                             | Full production-composed browser suite: `26 passed`                                   |
| Own-property lookup — `jira-standard-field-label.test.ts`                                                                  | `6 failed / 44 passed` against unguarded intermediate helper                                                                              | All 50 passed                                                                         |
| Routine field diagnostics — client diagnostic transport and server route tests                                             | One UI and two server failures                                                                                                            | UI transport/sink `133 passed`; report/contract/server combined `950 passed`          |
| Request retention and logging fault — `request-cancellation.test.ts`, `chat-approval-continuation-state.test.ts`           | One retention failure and one sink-fault failure                                                                                          | Final 536-test backend/report run                                                     |
| Original session, native/mixed effects, decision order and GET-only observation — `chat-tool-sources.continuation.test.ts` | Six currency, two read, one decision-order, four observation-race and one forged-POST failure, in successive intermediate implementations | All 16 cases passed in the final backend run                                          |
| Narrow cookie projection — `sessionCookie.test.ts`                                                                         | One failure                                                                                                                               | Cookie/app-session/log-fault combined: `52 passed`                                    |
| Direct grounded and native buffered lifetime — public-handler and native Jira turn tests                                   | One grounded failure with a passing unleased control; one buffered failure                                                                | Six explicit leased/unleased transport controls; final 536-test run                   |
| Restored UI lease, terminal answer, observer owner, early Stop and retry — API/restoration/hook tests                      | Successive focused runs exposed 3, 2, 2, 1 and 1 failures                                                                                 | Complete hook `247 passed`, API and restoration covered by full UI coverage           |
| Buffered UI owner, grounded opt-in and Voice opt-out — API/hook tests                                                      | Successive focused runs: 5 failures with one control; 2 with one control; 3 with one control                                              | Final 13-case transport/owner run and full UI coverage                                |
| Null-controller ABA and concurrent Stop coalescing — `useChatSession.test.tsx`                                             | `3 failed` against intermediate owner implementation                                                                                      | `11 passed`; complete hook and full UI coverage                                       |

## Transport and Stop ownership closeout

The integrated Knowledge-Pod case uses `/api/chats/messages/grounded`, not the ordinary Chat
stream. Its initially revoked approval exposed the missing lifetime path. The same bounded
continuation now covers ordinary streaming, native buffered fallback, direct grounded Chat and
mixed buffered grounding. The production-handler proofs are
[jiraChatToolTurn.test.ts:2451](../../packages/keiko-server/src/atlassian/jiraChatToolTurn.test.ts#L2451)
and [grounded-jira-mixed.public-handler.test.ts:3039](../../packages/keiko-server/src/grounded-jira-mixed.public-handler.test.ts#L3039).
Header-absent requests retain their existing disconnect cancellation. Canonical Voice explicitly
opts out on both buffered and grounded routes so barge-in keeps its immediate cancellation
semantics ([useChatSession.test.tsx:4467](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.test.tsx#L4467)).

A fresh independent audit found delayed and duplicate Stop responses could overwrite a newer turn
when a restored turn had no local controller. Three failing-first cases exposed the null-controller
ABA and duplicate POSTs; the fix uses opaque attempt ownership, invalidates it on new admission,
and coalesces an in-flight exact-target Stop. Eleven targeted cases then passed. Only the owning
attempt may publish its error, confirmation or status; original server-side approval/effect guards
remain authoritative. The opaque owner is at
[useChatSession.ts:5028](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.ts#L5028),
with regressions at [useChatSession.test.tsx:1993](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.test.tsx#L1993)
and [:2058](../../packages/keiko-ui/src/app/components/desktop/hooks/useChatSession.test.tsx#L2058).

The draft browser test now compares both canonical collapsed text and re-expanded full text, plus
the entire persisted tool transcript and canonical turn identity. Local expansion and unsubmitted
checkbox choices are not stored in the Chat record. Submitted exclusions remain part of the exact
server-recorded approval. These proofs cover canonical proposal, approval, receipt and batch data;
they do not promise persistence of unsubmitted local view choices.

## Review follow-up: Stop, cookie scope, timers, restart

An independent review of the reload work raised five findings, each repaired at its owning layer:

| Finding                                                   | Repair                                                                                                                                                | Owning proof                                                                                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stop waited for the server in ordinary Chat               | Only a turn awaiting the human's decision asks the server; every other send aborts its transport at once, and `cancelled: false` is a successful Stop | `Streaming.test.tsx` (immediate abort, no cancel request, no error); `useChatSession.test.tsx` stream, buffered and grounded immediate-Stop cases |
| Cookie Path was a prefix over the generic approval routes | Chat review routes moved to `/api/atlassian-connectors/chat-write-approval/:approvalId`, the cookie path is that prefix                               | `chatWriteApprovalCookieScope.test.ts`; `chatWriteApprovalRoutes.test.ts` (generic routes never consult the session)                              |
| Held-worker timers could keep the process alive           | Expiry and session timers are unreferenced                                                                                                            | `jiraChatToolTurn.test.ts` "held approval worker timers": `hasRef()` false, timers cleared, inventory zero after Stop, expiry and session end     |
| Unbounded restored-turn polling after a restart           | Existing reopen sweep fails pending turns (proved); browser observation backs off and stops after 120 attempts                                        | `db.test.ts` reopen case; `useRestoredToolTurn.test.tsx` backoff, cap and terminal-failed cases                                                   |
| Stop answered 200 or 404 depending on the turn            | One closed 200 `{ cancelled }` answer for every authenticated caller; missing session keeps 404                                                       | `jiraChatToolTurn.test.ts` "answers Stop uniformly for an authenticated caller"                                                                   |

Previous Stop pins that treated `cancelled: false` as an unconfirmed Stop now exercise the same
fail-closed invariant through a failed request, because `cancelled: false` means no worker runs.

## Limits and claim-table update for the integrator

- Axe/jsdom and automated Chromium journeys do not establish native screen-reader
  qualification or subjective visual readability. Existing EN/DE browser accessibility
  journeys include keyboard and visual-mode checks; they use synthetic transports.
- The matrix covers the requested card families and inventories the existing specialized
  tests. It does not assert that one matrix test exercises every one of the 439 operations.
- For the protected `4287-jira-claim-evidence.md`, update the EN/DE/UI row to cite this AC9
  matrix and disclose that raw built-in approval labels and pending-review lifetime required product fixes. Keep the
  explicit qualification that unknown custom IDs and Jira issue keys remain exact identity.

The protected ADR-0128 also needs the integrator's description of the bounded, same-session
page-reload continuation and exact explicit Stop. Neither the ADR nor the protected claim table
was edited here.
