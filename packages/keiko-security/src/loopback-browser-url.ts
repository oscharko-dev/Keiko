// The only URLs the macOS and Windows openers take on standard input are Keiko's own loopback origin,
// with an optional path and a percent-encoded pairing fragment: one line of printable ASCII without a quote, a backtick, a
// backslash or an angle bracket. A URL on port 80 carries no port once it is normalized. Anything
// else, a program path or a share included, is refused. The `file:` URL of a one-shot handoff page
// (`browser-handoff-page.ts`) is an argument of its opener and is not judged here.
const LOOPBACK_URL =
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:[/#][\w.~:/?#[\]@!$&()*+,;=%-]*)?$/u;

export function isLoopbackBrowserUrl(url: string): boolean {
  return LOOPBACK_URL.test(url);
}
