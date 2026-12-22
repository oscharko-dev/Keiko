// The only URLs Keiko hands to a browser are its own loopback origin, with an optional path and a
// percent-encoded pairing fragment: one line of printable ASCII without a quote, a backtick, a
// backslash or an angle bracket. A URL on port 80 carries no port once it is normalized. Anything
// else, a program path or a share included, never reaches a platform opener.
const LOOPBACK_URL =
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:[/#][\w.~:/?#[\]@!$&()*+,;=%-]*)?$/u;

export function isLoopbackBrowserUrl(url: string): boolean {
  return LOOPBACK_URL.test(url);
}
