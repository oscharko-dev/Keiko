// Tells whether a push over HTTP(S) that ran out of time was still waiting for the sign-in: Git's own
// HTTP trace shows that the server asked for one and that none was sent afterwards. A helper that
// waits for a person (a keychain window, a credential manager dialog) looks exactly like this; a
// network fault does not. The trace lines carry no body, Git redacts the sign-in header itself, and
// they are removed again before the output is read for anything else.

/** Push environment that makes Git write the HTTP trace to stderr. */
export const SIGN_IN_TRACE_ENV: Readonly<Record<string, string>> = {
  GIT_TRACE_CURL: "1",
  GIT_TRACE_CURL_NO_DATA: "1",
};

const TRACE_LINE = /^\d{2}:\d{2}:\d{2}\.\d{6} \S+:\d+ /u;
const ASKED = /<= Recv header: HTTP\/[\d.]+ 401\b/u;
const SENT = /=> Send header: authorization:/iu;

export interface SignInWatch {
  readonly read: (chunk: string) => void;
  readonly waiting: () => boolean;
}

/** One run's stderr, fed in chunks. */
export function createSignInWatch(): SignInWatch {
  let waiting = false;
  let rest = "";
  return {
    read: (chunk): void => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (ASKED.test(line)) waiting = true;
        else if (SENT.test(line)) waiting = false;
      }
    },
    waiting: (): boolean => waiting,
  };
}

/** The output without the trace: a trace line must never decide why a push failed. */
export function withoutSignInTrace(output: string): string {
  // Progress ends its lines with a carriage return only, so a trace line can follow one.
  return output
    .split(/(?<=[\r\n])/u)
    .filter((line) => !TRACE_LINE.test(line))
    .join("");
}
