// Hooks live in the hooks folder and, from Git 2.54, in any configuration file. Moving the folder
// away reaches only the first kind; the switch per event reaches the second, whatever its name.
const HOOK_EVENTS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
] as const;

/** The settings of every Git run that must run no hook at all, as key and value. */
export const HOOKS_OFF_SETTINGS: readonly (readonly [string, string])[] = [
  ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"],
  ...HOOK_EVENTS.map((event) => [`hook.${event}.enabled`, "false"] as const),
];

export const HOOKS_OFF_ARGS: readonly string[] = HOOKS_OFF_SETTINGS.flatMap(([key, value]) => [
  "-c",
  `${key}=${value}`,
]);
