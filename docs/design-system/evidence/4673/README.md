# Evidence for #4673: browser connection and Workbench draft retry

Captured with Playwright (Chromium, 1280x800, device scale factor 2) against the static UI export
served by the dev runner with the deterministic e2e configuration.

- `01-unpaired-connection-notice.png`: a browser without a session sees the connection notice
  instead of the workspace.
- `02-workbench-draft-save-refused.png`: a Workbench draft save the server refuses keeps the typed
  task and shows the notice with "Retry draft save" above the composer.
- `03-workbench-draft-saved-after-retry.png`: after the retry succeeds the notice disappears and
  the task text is unchanged.
