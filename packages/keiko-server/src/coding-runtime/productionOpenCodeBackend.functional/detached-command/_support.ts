// The lifecycle tests' detached process has to leave its command's process group, as a real detach
// does. OpenCode records each command's group and signals it when it lets the command go; a process
// still in that group can be ended there before the run's sweep looks, and the sweep then has
// nothing to reap.
//
// The fixture's own command stays in ../_support.ts unchanged: that file is part of the coding
// runtime's performance ruler, whose bytes the calibration pins.
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import { FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND } from "../_support.js";

/** What the lifecycle fixture asks the shell for: detached, but still in the command's group. */
const FIXTURE_COMMAND = `${FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND} > /dev/null 2>&1 &`;

export const DETACH_OUT_OF_GROUP_COMMAND = `LC_ALL=C /usr/bin/perl -e 'setpgrp(0, 0); exec @ARGV' ${FIXTURE_COMMAND}`;

/** The scripted model answer, with the fixture's detached command taken out of its group. */
export function detachedOutOfGroup(response: NormalizedResponse): NormalizedResponse {
  return {
    ...response,
    toolCalls: response.toolCalls.map((call) =>
      call.arguments.command === FIXTURE_COMMAND
        ? { ...call, arguments: { ...call.arguments, command: DETACH_OUT_OF_GROUP_COMMAND } }
        : call,
    ),
  };
}
