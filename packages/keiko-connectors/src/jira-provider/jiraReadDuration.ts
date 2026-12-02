// Owner decision 2026-11-24: a Jira read or report may take a minute (was 15 s and 30 s), the most
// the HTTP port admits for one request.
export const JIRA_READ_DURATION_MS = 60_000;
