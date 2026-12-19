# MemoriaViva learning passes

Keiko learns from a Chat later, in passes, never while the person waits for an answer (#4213,
ADR-0146 D4d). This page records how a pass is triggered, what bounds it and how the default pause
was measured.

## What a pass does

A turn written with memory on is marked on its stored message (`memory_learning`, plus the autonomy
mode the person asked for). Nothing is extracted at message time; the text stays in the Chat's own
messages. Each Chat keeps a learned position (`chat_memory_learning`: timestamp, insertion order)
that only moves forward.

A pass reads the messages after a Chat's position in Chat order, pairs each of the person's messages
with the answers up to their next message and learns from the person's words through the same
governed capture a turn used before (salience extraction, deterministic admission, mode-aware
status, hard denials first). The saved position moves forward after each settled turn. A stop before
it moves leaves that turn pending.

Learning confirmations also record the user turn's position beside the vault's existing per-chat
touch. The position and confirmation count commit together, so a retry after the vault write and
before the Chat cursor advances cannot reinforce the same fact twice. A later turn can still
confirm it again.

What the model leaves out of a message is not learned. The stated-preference fallback, which learned
from a list of preference phrases in the model's place, was removed with the admission chain
(#4205 L2), and with it the `statedPreferenceCount` field of `memory.learn.extraction`.

| Trigger        | When                                                                             |
| -------------- | -------------------------------------------------------------------------------- |
| `inactivity`   | No Chat work for the pause after a marked turn (default 15 s)                    |
| `chat-change`  | The person opens a different Chat than the one opened before                     |
| `startup`      | 5 s after the server listens, for what was left before the last stop             |
| `retry`        | The model was unavailable; backoff from 60 s, doubling, at most 30 min           |
| `continuation` | The pass hit its bounds (8 Chats, 16 turns per Chat); the rest follows after 1 s |

`KEIKO_MEMORY_LEARNING_IDLE_MS` (0 to 3,600,000) replaces the default pause; `0` learns as soon as a
turn settles, which the end-to-end lanes use.

A continuation visits pending Chats after the previous pass's last Chat before retrying older
unavailable Chats. Healthy Chats that reach a turn or message-page bound keep their own one-second
continuations; they take turns again after that Chat page tour. Advancing past a full page of system
messages is progress too. The usual backoff begins after these continuations have drained, and does
not retry unavailable Chats early. A continuation requires marked user work after its durable
position; unmarked trailing messages alone never start another pass. A pass that makes no cursor
progress keeps the existing backoff.

## Foreground work wins

Any serialized Chat turn (send, stream, grounded answer, delete) is foreground work. A pass does not
start while one runs, and a starting turn aborts a running pass. The abort reaches both extraction and
document embedding through the gateway. A response that arrives after cancellation cannot write the
affected candidate. The cancelled turn stays pending for the next pass.

## Outcomes per turn

- **Learned**: the capture ran; the position moves on.
- **Memory off**: a message written with memory off is never learned, even if memory is switched on
  later. It is also excluded from the learner's context for pronoun resolution and blocks that
  lookup from reaching any earlier message.
- **Unavailable**: the model is unavailable or a pending forget could not commit because of an audit
  or storage failure. The turn stays pending and a `retry` pass follows.
- **Failed** extraction keeps the turn pending. The vault counts failures by source message id
  across restarts. The opening turn retries alone. After `KEIKO_MEMORY_LEARNING_MAX_FAILED_PASSES`
  failures (positive safe integer, default 3), the cursor releases that turn alone. The count is
  cleared after the cursor commits, so a failed cursor write cannot reset the limit. Cancellation,
  model unavailability and unsuccessful erasure never spend this budget.

A forget that names a fact ("Vergiss, dass …") is noted for the pass whatever the switch said when
the person wrote it: an invalid `KEIKO_MEMORY` value, memory off or a Chat that opted out only keep
it out of learning (#4698). While it waits, a fact learned from the same Chat's earlier pending
messages that the forget names is never stored, so it is never shown on its way to being erased.
The database upgrade recovers the erasure flag for still-pending Forget messages admitted before
v101. The same erasure pass can then apply them while ordinary learning is parked. The upgrade
preserves the ordinary cursor and whether learning was allowed for each message. A forget that
refers to the previous message ("Vergiss das") leaves its tombstone at message time, which keeps
that message from being learned.

An edited message is a new turn: Chat messages are not edited in place, so the edit is learned as
the person's later words and the ordinary supersession rules (ADR-0146 D4c) decide whether it
replaces the earlier fact.

## The default pause, measured

The pause decides two things: how often a pass starts only to be cancelled by the person's next
message, and how many turns are learned before the person writes again. Measured on the licensed
WildChat-de anchor corpus (2,357 conversations, 7,988 follow-ups; gaps between consecutive answer
timestamps only, no text was read), assuming a pass of 20 s and 15 s of answer generation inside
each gap:

| Pause | Passes cancelled by the next message | Turns learned before the next message |
| ----: | -----------------------------------: | ------------------------------------: |
|  15 s |                               10.9 % |                                80.1 % |
|  30 s |                               11.2 % |                                71.6 % |
|  45 s |                                9.9 % |                                64.3 % |
|  60 s |                                8.0 % |                                58.5 % |
| 120 s |                                4.4 % |                                41.8 % |

Between 15 and 60 s the cancellation share hardly moves, while every second of extra pause loses
turns that could have been learned before the next message. A cancelled pass costs only the aborted
model call; the turn is learned again. The default is therefore 15 s. Longer pauses only pay off
beyond two minutes, where most turns wait for the next pause or for a change of Chat.

## Cost per turn

One learner call reads a window of up to eight consecutive waiting turns of a Chat
(`MAX_WINDOW_TURNS`), at most 24,000 characters of their words (`MAX_WINDOW_TEXT_CHARS`), so a
backlog no longer costs one serial model call per turn (#4844). A window holds only turns that may
reach the model on their own: a turn written with memory off, a clear statement (D4b) or a turn the
secret floor keeps back ends the window and is handled alone, so a window never carries words a
single-turn call would not. Each turn is shown with its date; the assistant's answer is marked as
context only, never as a source of the person's facts. The known facts shown are the union of each
turn's most similar facts, at most 24, numbered once for the whole window. Each item the model
returns names its turn; a fact that updates one an earlier turn of the same window stated names that
item's position (`earlier`), which resolves to the stored fact when the later turn is learned. The
answer is split per turn and every turn passes the same checks as before: verbatim evidence from its
own words, the secret floor and the structural relation check.

A readable response parses as one JSON value. An explicit empty list settles the turns. A
non-list root without an exact items envelope, incomplete JSON and replies above the response
bound keep the turns pending. Exactness requires every entry to pass the schema and reference
checks. A partial response still saves valid items. A drop with a known turn is counted for that
turn. An item without a valid turn number keeps the whole window pending. Only the opening turn
spends a failed attempt while a shared call cannot identify the responsible turn.

The structured gateway schema requires `kind` and `relevance`. The current prompt alone omits
both. Each item with a valid turn number gets at most one structural drop reason. Missing
relevance takes precedence when both labels are absent. A valid level without a kind yields
`missing-kind`. Neither case earns a default label or confidence. If every drop belongs to a
known turn, the cursor advances even when no fact is stored. To distinguish this from an empty
list, compare the attempted, malformed and stored counts with `memory.learn.dropped` for the
same correlation and check the extraction's `schemaPath`.

The call asks for `reasoningEffort: "low"` where the model's capability lists that effort, and
otherwise for the gateway's `reasoningPreference: "low"`: few gateways declare their efforts, so the
preference is what reaches most installations. The gateway sends that preference only to a
deployment it has seen reasoning by default and stops asking a deployment that rejected it while
that gateway configuration lives, so the learner never switches reasoning on for a model that
answers without it (`salienceReasoningEffortFor`, `openai-adapter.ts`). A turn without a letter or
digit in any script ("?!", "👍") costs no call. Every worded turn, a question too, reaches the model:
whether it states a fact is the model's to read, not a rule's.

## Evidence

`memory.learn.pass.started` and `memory.learn.pass.settled` carry the pass id as correlation and the
triggering request (or `UNKNOWN_CORRELATION_ID` for a timer) as parent. The settled line records the
closed trigger and outcome, Chat, turn, learned, skipped, memory-off, forgotten, failed and released counts,
the limit and the closed outcome `released-after-failures` when a turn is released,
the capture action count, the Chats still pending, the backlog it found (`backlogTurnCount`, the
turns waiting in the Chats it read, at most one page each, and `oldestBacklogAgeMs`, how long the
oldest of them had waited; #4844), the learner calls it made (`learnerCallCount`), the duration and, for a cancelled pass, the cancellation
latency. The learning model call carries the pass id as its parent correlation, and the
existing `memory.learn.extraction`, `memory.learn.dropped` and `memory.learn.relation` lines carry
the turn's correlation. Extraction counts attempted entries, malformed and truncated entries,
valid kinds and levels, and admissions. The opening extraction accounts for unassigned entries
once. Settlement counts new stored facts after policy and duplicate checks. No words of the person or of a fact enter the Activity Log.
