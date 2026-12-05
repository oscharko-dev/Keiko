import type { GitHubReadBinding } from "./provider.js";

const WINDOW_MS = 60_000;
// Leave room in GitHub's independently metered search quota for other clients.
const SEARCHES_PER_WINDOW = 8;

/** One rolling window per GitHub account and deployment, shared by every call on this host. */
export function createGitHubSearchWindow(): (binding: GitHubReadBinding) => number | undefined {
  const accounts = new Map<string, number[]>();
  return (binding) => {
    const now = performance.now();
    const cutoff = now - WINDOW_MS;
    for (const [key, timestamps] of accounts) {
      if ((timestamps.at(-1) ?? 0) <= cutoff) accounts.delete(key);
    }
    const key = binding.endpoints.restUrl + "/" + String(binding.accountId);
    const timestamps = (accounts.get(key) ?? []).filter((time) => time > cutoff);
    const oldest = timestamps[0];
    if (timestamps.length >= SEARCHES_PER_WINDOW && oldest !== undefined)
      return Math.ceil((oldest + WINDOW_MS - now) / 1000);
    timestamps.push(now);
    accounts.set(key, timestamps);
    return undefined;
  };
}
