// What Chrome, Safari and Firefox call a request that reached nobody. It is a browser's English
// code, not a reason a person can act on. Firefox says "fetch resource" without an article.
const NETWORK_FAILURE =
  /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch (?:a )?resource\.?)$/u;

export function isNetworkFailureMessage(message: string): boolean {
  return NETWORK_FAILURE.test(message.trim());
}
