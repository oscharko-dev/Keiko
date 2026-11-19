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

When the model's items for a message yield no fact, a preference the person states about themself in
a sentence of its own ("Ich bevorzuge …", "I prefer …") is still learned from their words. It passes
the same admission, relation and denial checks as a model item, so a question, a quote, someone
else's preference or an identifier stays out. A sentence cut short at an abbreviation ("z.B.") is
not learned, nor is a sentence split inside brackets or quotes, and a message with two such sentences is left to the model. Beside any stored preference the fallback only confirms a repeat or replaces a reversed
or negated one; "I prefer spaces" beside "I prefer tabs" is left to the model, so the fallback never
stores a second, possibly contradicting preference.
The vocabulary is deliberately narrow: only these explicit first-person preference openings.
`memory.learn.extraction` counts the facts it learned or confirmed as `statedPreferenceCount`.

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

## Switching memory off (operators and people)

Memory has two central switches beside the Chat's own opt-out (#4214, ADR-0146 D4e). Memory is on
only when the operator's switch, the person's switch and the Chat all allow it.

| Switch   | How to set it                                                                  | Default |
| -------- | ------------------------------------------------------------------------------ | ------- |
| Operator | `KEIKO_MEMORY=off` in the server's environment; `on` or absent keeps it on     | on      |
| Person   | `PUT /api/memory/enablement` with `{"enabled": false}`; `GET` reads the result | on      |

`KEIKO_MEMORY` is read once when the server starts. Any value other than `on` or `off` (case
ignored, an empty value included) fails closed: memory stays off and the start is logged as
`memory.switch.operator.resolved` with state `invalid`. `GET /api/health` (field `memoryEnablement`)
and `keiko status` show the effective state and which switch decided; the `GET /api/memory/enablement`
body adds the Chat's input when asked with `?chat=on` or `?chat=off`.

While memory is off nothing is retrieved or sent to a model on any surface (Chat, grounded answers,
regeneration, voice, coding runs, the editor's coding context, workflows, `POST /api/memory/context`),
nothing is learned and nothing is promoted: a person's own "remember" is refused with
`memory-off-operator` or `memory-off-person` and the answer says memory is off, and maintenance
(`POST /api/memory/maintenance` and the Chat's opportunistic pass) promotes no legacy `proposed`
record (`promotionHeld: memory-off` on its selection line). Switching memory off consumes the marks
of turns written while memory was on at once, without a model call, and a learning pass that runs
while memory is off does the same, so those turns are never learned if memory is switched on again.
Seeing, correcting, deleting and an explicit forget keep working, as do archive, expiry and
purge. A person setting that cannot be read counts as off (`person: "unreadable"` in health).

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
- **Failed**: other extraction errors are recorded as body-free diagnostics and retried. After three
  attempts the turn is skipped so it cannot hold the Chat back.

A forget the pass reaches in Chat order ("Vergiss, dass …") is applied again to the facts the pass
has just learned from the same Chat's earlier messages, which were still pending when the person
asked. A forget that refers to the previous message ("Vergiss das") leaves its tombstone at message
time, which keeps that message from being learned.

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

## Evidence

`memory.learn.pass.started` and `memory.learn.pass.settled` carry the pass id as correlation and the
triggering request (or `UNKNOWN_CORRELATION_ID` for a timer) as parent. The settled line records the
closed trigger and outcome, Chat, turn, learned, skipped, memory-off, forgotten and failed counts,
the capture action count, the Chats still pending, the duration and, for a cancelled pass, the
cancellation latency. The learning model call carries the pass id as its parent correlation, and the
existing `memory.learn.extraction`, `memory.learn.dropped` and `memory.learn.relation` lines carry
the turn's correlation. No words of the person or of a fact enter the Activity Log.
