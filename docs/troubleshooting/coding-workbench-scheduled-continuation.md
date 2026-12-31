# Coding Workbench Scheduled Continuation Does Not Run

Operator guidance for a Coding Workbench task whose schedule, created by its model in a native run,
is due but has not continued the task. The entry follows the
[troubleshooting entry template](./_template.md).

---

## A due schedule waits, or was paused after missed wakes

| Field             | Value                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Severity          | Low                                                                                      |
| Surface           | Local UI / Coding Workbench                                                              |
| Stable identifier | `coding-runtime.schedule.wake`, `coding-runtime.schedule.control`, `outcome=auto-paused` |

**Symptom**

The task's Scheduled continuations list in the Coding Workbench shows a schedule whose time has
passed, with a waiting reason, or shows it as paused although nobody paused it. No scheduled
continuation run appears in Coding History.

**Root Cause**

Keiko continues a task only while Keiko runs, and only when the runtime slot is free (ADR-0137,
"Scheduled continuations"). A due schedule waits:

- `run-active`: the runtime is not free. A run of this task or another one is starting, live or
  held for undo, or Keiko is still finishing an earlier step. The wake starts once that is over.
  After the task's last run was interrupted, the wake also waits for your next message in that
  task.
- `workspace-inactive`: the task belongs to a workspace other than the active one, or is not this
  operator's task.
- `retrying`: the task woke less than a minute ago, or the previous wake of this schedule was
  missed and the next attempt backs off (one minute, doubling, at most an hour).
- `unprotected-choice` (Windows): the sandbox helper does not start, or its start check got no
  answer, and nobody has allowed runs without it since Keiko started. A wake asks nobody.

A wake whose schedule did not fire within two minutes is a miss. Three misses in a row pause the
schedule, recorded with `initiator=missed-wakes`. The usual causes are a task whose retained
session is gone (expired, refused by the retention audit, or replaced by a run without the
schedule) and a deployment ceiling or mode that refuses the start.

A wake whose retained session cannot be continued pauses its schedule at once, recorded with
`initiator=blocked-wake` after a wake line with `refusal=session-blocked`. A wake runs without
Memory, so a session that holds memory text cannot be woken; the entry and its schedules are kept.
Continue the task by hand (a new message) or delete the schedule. A wake whose retained copy failed
on a filesystem or database fault (session continuity `outcome=failed`, `reason=copy-failed`) is a
missed start instead: the schedule backs off and pauses only after three misses in a row, so check
free disk space and other processes holding the state database.

**Diagnostic Steps**

Export and analyze the activity log, then look for the task's `coding-runtime.schedule.wake` lines:

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --clusters
```

A `waiting` line carries the closed `wait`; a `refused` line the closed `refusal`; a `missed` line
the `missCount`; a `retain-lost` line means the wake run did not leave a retained session within ten
minutes. The wake run's own `coding-runtime.schedule.lease` and `coding-runtime.session-continuity`
lines carry its run id as correlation and say whether the schedule fired and whether the session
was resumed. The lines hold digests and counts only, never a schedule's name or prompt.

**Resolution**

For `run-active` and `retrying`, the wake starts by itself, with one exception: after the task's
last run was interrupted, send the task a new message first. For
`workspace-inactive`, open the task's workspace. For `unprotected-choice`, start a run in the
Workbench and answer its question, or have IT allow `keiko-runtime-supervisor.exe`; Keiko looks
again after at most an hour. A schedule paused after missed wakes resumes with
Resume in the Workbench once the task runs normally again; a schedule that is no longer wanted is
removed with Delete. Do not edit the retained session store by hand: its audit is a safety boundary,
and Keiko removes an entry it has refused or that has expired.
