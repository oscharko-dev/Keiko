import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { emitLauncherEntryForm } from "./launcher-activity-log.js";

describe("launcher activity log proof", () => {
  it("records the form of the program a shortcut starts, without its path", () => {
    const events: SecurityLogEvent[] = [];

    emitLauncherEntryForm(
      { write: (event) => void events.push(event) },
      "entry-only-unsafe-node-path",
      "00000000-0000-4000-8000-000000000001",
    );

    expect(events).toHaveLength(1);
    const record = expectActivityLogProof(
      "cli.launcher.entry-selected.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(record).toMatchObject({
      correlationId: "00000000-0000-4000-8000-000000000001",
      entryForm: "entry-only-unsafe-node-path",
      programArgumentCount: 0,
    });
  });
});
