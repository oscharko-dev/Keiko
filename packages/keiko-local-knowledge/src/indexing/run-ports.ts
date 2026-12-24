import type { IndexingOptions } from "./types.js";

type RunPort = "auditSink" | "logSink" | "signal" | "now" | "idSource";

/** The optional ports a pod lane hands on to its run, without the ones it was not given. */
export function givenRunPorts(deps: {
  readonly [Port in RunPort]?: IndexingOptions[Port] | undefined;
}): Pick<IndexingOptions, RunPort> {
  return {
    ...(deps.auditSink !== undefined ? { auditSink: deps.auditSink } : {}),
    ...(deps.logSink !== undefined ? { logSink: deps.logSink } : {}),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.idSource !== undefined ? { idSource: deps.idSource } : {}),
  };
}
