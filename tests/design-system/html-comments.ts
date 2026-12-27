// A space keeps the two sides of a removed comment apart: with nothing in its place they could
// join into a new comment opener, and a later check would read a text the page never held.
export function withoutHtmlComments(source: string): string {
  return source.replace(/<!--[\s\S]*?-->/gu, " ");
}
