"use client";

import { useId, type KeyboardEvent, type ReactNode } from "react";
import type {
  CodingSafeActivityFeed,
  CodingSafeActivityOutputShortened,
  CodingSafeActivityTool,
  CodingSafeActivityToolFailureOrigin,
  CodingSafeActivityToolOutput,
  CodingSafeActivityToolRefusalCause,
  CodingSafeActivityToolText,
} from "@oscharko-dev/keiko-contracts";
import { codingSafeActivityStateFailureOrigin } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { useLocale } from "@/lib/i18n";
import { translateErrorText } from "../../format-error-i18n";
import { Icons } from "../../Icons";
import { JiraSignInCheck } from "../../JiraPodWait";
import { jiraSignInCheck } from "../../jira-read-verification";

import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { completeDiffText } from "./codingWorkbenchToolSubject";
import { DiffBlockView } from "./CodingWorkbenchRichContent";
import { CopyButton, CopyFrame, type CopySubject } from "../../copy/CopyButton";
import jiraStyles from "./CodingWorkbenchJiraRead.module.css";
import styles from "./CodingWorkbenchWindow.module.css";

// A tool row says what happened and who caused it: the command it ran, where a failure came from
// (Keiko's governance, the command, the tool, the clock or a stop), the message the agent was
// handed and the ends of what the command printed. Everything here is untrusted workspace text the
// server already put through the credential floor; it is rendered as text only.

/** A call's duration is worth a word from one second on. */
const SHOWN_DURATION_MS = 1_000;

/** Where a call that did not succeed failed; a failed call without a named origin is the tool's. */
export function toolFailureOrigin(
  tool: CodingSafeActivityTool,
): CodingSafeActivityToolFailureOrigin | undefined {
  const facts = tool.presentation ?? {};
  // A verification or Git step says what happened in its own outcome vocabulary.
  if (facts.verificationOutcome !== undefined || facts.gitOutcome !== undefined) return undefined;
  return facts.failureOrigin ?? codingSafeActivityStateFailureOrigin(tool.state, facts.exitCode);
}

/** A failure a person has to read opens by itself; a stopped call stays one line. */
export function opensWithFailure(origin: CodingSafeActivityToolFailureOrigin | undefined): boolean {
  return origin !== undefined && origin !== "cancelled";
}

function JiraVerificationLabel(): ReactNode {
  const locale = useLocale();
  const AlertIcon = Icons.alert;
  return (
    <span className={jiraStyles.cmpVerification}>
      <AlertIcon size={14} />
      {translateErrorText(locale, "chat.error.jiraPodVerification.title")}
    </span>
  );
}

/** The short label at the end of a failed row: who caused it, and how often it failed already. */
export function ToolFailureLabel({
  tool,
  origin,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly origin: CodingSafeActivityToolFailureOrigin;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (jiraSignInCheck(tool)) return <JiraVerificationLabel />;
  const repeated = tool.presentation?.failureCount ?? 1;
  return (
    <span className={styles.cmpToolFailureLabels}>
      {repeated > 1 ? (
        <span className={styles.cmpToolRepeated}>
          {t("codingWorkbench.activity.failedTimes", { count: repeated })}
        </span>
      ) : null}
      <span
        className={styles.cmpToolFailureOrigin}
        data-origin={origin}
        data-held-up={heldUpByLeftover(tool)}
      >
        <span className={styles.cmpToolFailureIcon} aria-hidden="true" />
        {t(`codingWorkbench.activity.failureOrigin.${failureOriginLabel(tool, origin)}`)}
      </span>
    </span>
  );
}

// A step the person declined, or nobody decided in time, was stopped by the person's decision, not by
// Keiko's policy, so the row names that decision instead of "Blocked by Keiko" (U-36, #4491).
function failureOriginLabel(
  tool: CodingSafeActivityTool,
  origin: CodingSafeActivityToolFailureOrigin,
): CodingSafeActivityToolFailureOrigin | CodingSafeActivityToolRefusalCause {
  const cause = tool.presentation?.refusalCause;
  return origin === "keiko-refused" && cause !== undefined ? cause : origin;
}

/** How long a settled call ran, muted, from one second on. */
export function ToolDuration({
  durationMs,
  t,
  format,
}: {
  readonly durationMs: number | undefined;
  readonly t: CodingWorkbenchTranslate;
  readonly format: (durationMs: number) => string;
}): ReactNode {
  if (durationMs === undefined || durationMs < SHOWN_DURATION_MS) return null;
  return (
    <span className={styles.cmpToolDuration}>
      {t("codingWorkbench.activity.took", { duration: format(durationMs) })}
    </span>
  );
}

// What the model received of a shortened result, in plain words: the person still sees the rest.
function ToolOutputShortenedHint({
  shortened,
  t,
}: {
  readonly shortened: CodingSafeActivityOutputShortened;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { keptLines, totalLines } = shortened;
  return (
    <p className={styles.cmpToolHint}>
      {keptLines === undefined || totalLines === undefined
        ? t("codingWorkbench.activity.outputShortened.hint")
        : t("codingWorkbench.activity.outputShortened.hintLines", {
            kept: keptLines,
            total: totalLines,
          })}
    </p>
  );
}

/** What an opened failed row says first: what went wrong, in plain words, and what happens next. */
export function ToolFailureExplanation({
  tool,
  origin,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly origin: CodingSafeActivityToolFailureOrigin;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (jiraSignInCheck(tool)) return <JiraSignInCheck />;
  const cause = tool.presentation?.refusalCause;
  const causeText =
    cause === undefined ? undefined : t(`codingWorkbench.activity.refusalCause.${cause}`);
  return (
    <div className={styles.cmpToolFailure}>
      <p className={styles.cmpToolOutcome}>
        {failureLead(tool, origin, t)}
        {causeText === undefined ? null : ` ${causeText}`}
      </p>
      {nativeEditHint(tool) !== undefined ||
      tool.presentation?.refusalReason !== undefined ||
      origin === "keiko-refused" ||
      origin === "cancelled" ? null : (
        <p className={styles.cmpToolHint}>{t("codingWorkbench.activity.failure.agentRetries")}</p>
      )}
    </div>
  );
}

/**
 * The temporary file of an earlier edit that holds this read or edit up. The server names it only when
 * Keiko itself refused the step; a file another program has open is the tool's error instead.
 */
function leftoverFile(tool: CodingSafeActivityTool): string | undefined {
  const facts = tool.presentation;
  if (facts?.failureOrigin !== "keiko-refused") return undefined;
  const heldUp =
    facts.refusalReason === undefined || facts.refusalReason === "EDIT_WRITE_NOT_APPLIED";
  return heldUp ? facts.affectedRelativePath : undefined;
}

/** Marks a refused step the person can free now; absent on every other row. */
export function heldUpByLeftover(tool: CodingSafeActivityTool): true | undefined {
  return leftoverFile(tool) === undefined ? undefined : true;
}

/** The person's own content that an edit could neither publish nor put back; Keiko kept it aside. */
function retainedOriginal(tool: CodingSafeActivityTool): string | undefined {
  const facts = tool.presentation;
  return facts?.refusalReason === "EDIT_ROLLBACK_INCOMPLETE"
    ? facts.affectedRelativePath
    : undefined;
}

/** The outcome sentence already names this row's file, so no second line repeats it. */
export function namesItsFile(tool: CodingSafeActivityTool): boolean {
  return (leftoverFile(tool) ?? retainedOriginal(tool)) !== undefined;
}

// A bare name is a file at the top level, or one whose folder the server does not show.
function filePlace(
  key: "leftover" | "retained",
  path: string,
  t: CodingWorkbenchTranslate,
): string {
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  return cut === -1
    ? t(`codingWorkbench.activity.${key}.inProject`, { name })
    : t(`codingWorkbench.activity.${key}.inFolder`, { name, folder: path.slice(0, cut) });
}

function namedFileLead(
  tool: CodingSafeActivityTool,
  t: CodingWorkbenchTranslate,
): string | undefined {
  const original = retainedOriginal(tool);
  if (original !== undefined) return filePlace("retained", original, t);
  const path = leftoverFile(tool);
  if (path === undefined) return undefined;
  const step = tool.presentation?.refusalReason === undefined ? "read" : "edit";
  return [
    t(`codingWorkbench.activity.leftover.${step}`),
    filePlace("leftover", path, t),
    t("codingWorkbench.activity.leftover.next"),
  ].join(" ");
}

// Use the most specific closed fact first, including the read that an edit depended on.
function editFailureLead(
  facts: CodingSafeActivityTool["presentation"],
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (facts?.refusalReason === undefined) return undefined;
  if (facts.editReadReason !== undefined)
    return t(`codingWorkbench.activity.editRead.${facts.editReadReason}`);
  if (facts.editPrepareCause !== undefined)
    return t(`codingWorkbench.activity.editPrepare.${facts.editPrepareCause}`);
  // `namedFileLead` answered for a leftover already, so a path here is a file another program holds.
  if (facts.affectedRelativePath !== undefined) {
    if (facts.refusalReason === "EDIT_WRITE_NOT_APPLIED")
      return t("codingWorkbench.activity.editOpenFile");
    if (facts.refusalReason === "EDIT_WRITE_ROLLED_BACK")
      return t("codingWorkbench.activity.editOpenFileRestored");
  }
  if (facts.refusalReason === "FILE_NOT_UTF8")
    return t("codingWorkbench.activity.editRefusalNotUtf8");
  return t(`codingWorkbench.activity.editRefusal.${facts.refusalReason}`);
}

// Native edit errors have no closed lock code. Keep the original message in the details,
// and never infer a lock just from a failed edit or a name containing "EBUSY".
function nativeEditHint(tool: CodingSafeActivityTool): "editBusy" | "editUnknown" | undefined {
  if (tool.tool !== "edit" || tool.state !== "failed" || toolFailureOrigin(tool) !== "tool-error")
    return undefined;
  const facts = tool.presentation;
  if (facts?.refusalReason !== undefined) return undefined;
  return nativeEditError(facts?.errorText?.text);
}

function nativeEditError(message: string | undefined): "editBusy" | "editUnknown" | undefined {
  if (message === undefined || !message.startsWith("Unable to edit ")) return undefined;
  if (
    /: (?:Error: )?(?:EBUSY:|ERROR_SHARING_VIOLATION\b|The process cannot access the file because it is being used by another process\b)/iu.test(
      message,
    )
  )
    return "editBusy";
  return message.includes(": ") ? undefined : "editUnknown";
}

export function hasEditGuidance(tool: CodingSafeActivityTool): boolean {
  return (
    (tool.presentation?.failureOrigin === "keiko-refused" &&
      tool.presentation.refusalReason !== undefined) ||
    nativeEditHint(tool) !== undefined
  );
}

/** Folded edits keep the guidance of the opened step without fetching its body. */
export function foldedEditGuidance(
  tool: CodingSafeActivityTool,
  t: CodingWorkbenchTranslate,
): string | undefined {
  const facts = tool.presentation;
  const hint = nativeEditHint(tool);
  if (hint !== undefined) return t(`codingWorkbench.activity.${hint}`);
  if (facts?.failureOrigin !== "keiko-refused") return undefined;
  return namedFileLead(tool, t) ?? editFailureLead(facts, t);
}

function failureLead(
  tool: CodingSafeActivityTool,
  origin: CodingSafeActivityToolFailureOrigin,
  t: CodingWorkbenchTranslate,
): string {
  const hint = nativeEditHint(tool);
  if (hint !== undefined) return t(`codingWorkbench.activity.${hint}`);
  const named = namedFileLead(tool, t);
  if (named !== undefined) return named;
  const edit = editFailureLead(tool.presentation, t);
  if (edit !== undefined) return edit;
  if (origin === "keiko-refused" && tool.presentation?.refusalCause !== undefined) {
    return t("codingWorkbench.activity.failure.not-run");
  }
  const exitCode = tool.presentation?.exitCode;
  return origin === "command-failed" && exitCode !== undefined
    ? t("codingWorkbench.activity.failure.command-failed", { code: exitCode })
    : t(`codingWorkbench.activity.failure.${failureSentence(origin)}`);
}

function failureSentence(
  origin: CodingSafeActivityToolFailureOrigin,
): Exclude<CodingSafeActivityToolFailureOrigin, "command-failed"> | "command-failed-unknown" {
  return origin === "command-failed" ? "command-failed-unknown" : origin;
}

/** The opened row's text: the agent's prompt, the call's arguments, its message and its result. */
export function ToolTextDetail({
  tool,
  fullDiff,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly fullDiff?: string | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const facts = tool.presentation;
  if (facts?.detailOmitted === true) {
    return <p className={styles.cmpToolHint}>{t("codingWorkbench.activity.detailOmitted")}</p>;
  }
  if (facts === undefined) return null;
  if (jiraSignInCheck(tool)) {
    return <TechnicalToolDetails tool={tool} t={t} structuredOutput includeError />;
  }
  const outputInDetails = isStructuredOutput(facts.output);
  return (
    <>
      {facts.taskPrompt === undefined ? null : (
        <ToolTextBlock
          label={t("codingWorkbench.activity.prompt")}
          what="task"
          text={facts.taskPrompt.text}
          truncated={facts.taskPrompt.truncated}
          t={t}
        />
      )}
      <ToolErrorMessage tool={tool} t={t} />
      {facts.output === undefined || outputInDetails ? null : (
        <ToolOutputBlock tool={tool} output={facts.output} fullDiff={fullDiff} t={t} />
      )}
      <TechnicalToolDetails tool={tool} t={t} structuredOutput={outputInDetails} />
      {facts.outputShortened === undefined ? null : (
        <ToolOutputShortenedHint shortened={facts.outputShortened} t={t} />
      )}
    </>
  );
}

// Only the start of a cut output is there. A log line may open with a bracket too ("[12:00:01]",
// "[1/3] Building"), so a number or literal counts only where an array would go on after it.
const STRUCTURED_STARTS: readonly RegExp[] = [
  /^\{\s*(?:["}]|$)/u,
  /^\[\s*(?:["[\]{]|$)/u,
  /^\[\s*(?:-?\d[\d.eE+-]*|true|false|null)\s*(?:,|$|\]\s*$)/u,
];

function isStructuredOutput(output: CodingSafeActivityToolOutput | undefined): boolean {
  const start = output?.head.trimStart();
  if (output === undefined || start === undefined || !/^[[{]/u.test(start)) return false;
  if (output.truncated || output.hiddenLineCount > 0) {
    return STRUCTURED_STARTS.some((pattern) => pattern.test(start));
  }
  try {
    const value: unknown = JSON.parse(output.tail === "" ? start : `${start}\n${output.tail}`);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

function ToolErrorMessage({
  tool,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const error = tool.presentation?.errorText;
  return error === undefined ? null : (
    <ToolTextBlock
      label={t("codingWorkbench.activity.agentMessage")}
      what="message"
      text={error.text}
      truncated={error.truncated}
      t={t}
    />
  );
}

function TechnicalToolDetails({
  tool,
  t,
  structuredOutput,
  includeError = false,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly t: CodingWorkbenchTranslate;
  readonly structuredOutput: boolean;
  readonly includeError?: boolean;
}): ReactNode {
  const { input, output } = tool.presentation ?? {};
  if (input === undefined && !structuredOutput && !includeError) return null;
  return (
    <details className={styles.cmpToolDetails}>
      <summary>{t("codingWorkbench.activity.technicalDetails")}</summary>
      {includeError ? <ToolErrorMessage tool={tool} t={t} /> : null}
      {input === undefined ? null : (
        <ToolTextBlock
          label={t("codingWorkbench.activity.input")}
          what="input"
          text={input.text}
          truncated={input.truncated}
          t={t}
        />
      )}
      {structuredOutput && output !== undefined ? (
        <ToolOutputBlock tool={tool} output={output} t={t} />
      ) : null}
    </details>
  );
}

function ToolTextBlock({
  label,
  what,
  text,
  truncated,
  t,
}: {
  readonly label: string;
  readonly what: CopySubject;
  readonly text: string;
  readonly truncated: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const captionId = useId();
  return (
    <figure className={styles.cmpToolBlock} aria-labelledby={captionId}>
      <figcaption className={styles.cmpToolBlockHead}>
        <span id={captionId} className={styles.cmpToolBlockLabel}>
          {label}
        </span>
        <CopyButton what={what} text={copiedText({ text, truncated }, t)} />
      </figcaption>
      <pre className={styles.cmpToolText} translate="no">
        {text}
      </pre>
      {truncated ? (
        <p className={styles.cmpToolHint}>{t("codingWorkbench.activity.textShortened")}</p>
      ) : null}
    </figure>
  );
}

// A subagent's output is the report its child sent back, so it is labelled as that report. A file
// change whose whole diff the feed carries shows it as the Changes panel's diff view; anything it
// cannot lay out stays the plain text below.
function ToolOutputBlock({
  tool,
  output,
  fullDiff,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly output: CodingSafeActivityToolOutput;
  readonly fullDiff?: string | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const plain =
    fullDiff === undefined ? (
      <ToolOutputText output={output} report={tool.tool === "subagent"} t={t} />
    ) : (
      <ToolTextBlock
        label={t("codingWorkbench.activity.output")}
        what="output"
        text={fullDiff}
        truncated={false}
        t={t}
      />
    );
  const diff = fullDiff ?? completeDiffText(tool);
  if (diff === undefined) return plain;
  return (
    <DiffBlockView
      text={diff}
      standard={plain}
      surface="tool-diff"
      regionLabel={t("codingWorkbench.activity.diffRegion")}
      requireComplete={fullDiff !== undefined}
    />
  );
}

// A text Keiko shortened says so in its copy as well.
function copiedText(
  { text, truncated }: Pick<CodingSafeActivityToolText, "text" | "truncated">,
  t: CodingWorkbenchTranslate,
): string {
  return truncated ? `${text}\n[${t("codingWorkbench.activity.textShortened")}]` : text;
}

function hiddenLinesText(
  { hiddenLineCount }: CodingSafeActivityToolOutput,
  t: CodingWorkbenchTranslate,
): string {
  return hiddenLineCount === 1
    ? t("codingWorkbench.activity.hiddenLines.one")
    : t("codingWorkbench.activity.hiddenLines", { count: hiddenLineCount });
}

// What the person sees of an output, with the notes about the lines between and about cut lines: a
// copy never holds less than it seems to, and never more than is shown.
function shownOutputText(
  output: CodingSafeActivityToolOutput,
  t: CodingWorkbenchTranslate,
): string {
  return [
    output.head,
    ...(output.hiddenLineCount > 0 ? [`[${hiddenLinesText(output, t)}]`] : []),
    ...(output.tail === "" ? [] : [output.tail]),
    ...(output.truncated ? [`[${t("codingWorkbench.activity.linesShortened")}]`] : []),
  ].join("\n");
}

function ToolOutputText({
  output,
  report,
  t,
}: {
  readonly output: CodingSafeActivityToolOutput;
  readonly report: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const captionId = useId();
  const label = t(
    report ? "codingWorkbench.activity.subagentReport" : "codingWorkbench.activity.output",
  );
  return (
    <figure className={styles.cmpToolBlock} aria-labelledby={captionId}>
      <figcaption className={styles.cmpToolBlockHead}>
        <span id={captionId} className={styles.cmpToolBlockLabel}>
          {label}
        </span>
        <CopyButton what={report ? "report" : "output"} text={shownOutputText(output, t)} />
      </figcaption>
      <pre className={styles.cmpToolText} translate="no">
        {output.head}
      </pre>
      {output.hiddenLineCount > 0 ? (
        <p className={styles.cmpToolHiddenLines}>{hiddenLinesText(output, t)}</p>
      ) : null}
      {output.tail === "" ? null : (
        <pre className={styles.cmpToolText} translate="no">
          {output.tail}
        </pre>
      )}
      {output.truncated ? (
        <p className={styles.cmpToolHint}>{t("codingWorkbench.activity.linesShortened")}</p>
      ) : null}
    </figure>
  );
}

type ShownCommand = NonNullable<NonNullable<CodingSafeActivityTool["presentation"]>["command"]>;

/** What a console panel copies: the command, when it is known, and what it shows of the output. */
function consoleCopy(
  command: ShownCommand | undefined,
  shown: string,
): { readonly what: "command" | "output"; readonly text: string } {
  return command === undefined
    ? { what: "output", text: shown }
    : { what: "command", text: `$ ${command.text}${command.truncated ? "…" : ""}\n${shown}` };
}

/**
 * A shell call's output as one console panel (#4586): its first lines, the lines between counted,
 * its last lines, and in its footer what the model received of it. Bounded by the feed contract, so
 * the panel never needs a scroll of its own.
 */
export function CommandOutput({
  tool,
  t,
}: {
  readonly tool: CodingSafeActivityTool;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const output = tool.presentation?.output;
  const shortened = tool.presentation?.outputShortened;
  if (output === undefined) {
    return (
      <>
        <p className={styles.cmpCmdNoOutput}>{t("codingWorkbench.activity.commandRow.noOutput")}</p>
        {shortened === undefined ? null : <ToolOutputShortenedHint shortened={shortened} t={t} />}
      </>
    );
  }
  const disclosure = (
    <figure className={styles.cmpCmdOutput} aria-label={t("codingWorkbench.activity.output")}>
      <CopyFrame {...consoleCopy(tool.presentation?.command, shownOutputText(output, t))}>
        <pre className={styles.cmpCmdOutputText} translate="no">
          {output.head}
        </pre>
      </CopyFrame>
      {output.hiddenLineCount > 0 ? (
        <p className={styles.cmpCmdHiddenLines}>{hiddenLinesText(output, t)}</p>
      ) : null}
      {output.tail === "" ? null : (
        <pre className={styles.cmpCmdOutputText} translate="no">
          {output.tail}
        </pre>
      )}
      <CommandOutputFooter output={output} shortened={shortened} t={t} />
    </figure>
  );
  return isStructuredOutput(output) ? (
    <details className={styles.cmpToolDetails}>
      <summary>{t("codingWorkbench.activity.technicalDetails")}</summary>
      {disclosure}
    </details>
  ) : (
    disclosure
  );
}

// What the panel's footer states: long lines Keiko cut for the view, and how much of the result the
// model received when the runtime shortened it. Attached to the output it describes, never a label
// of its own elsewhere on the row.
function CommandOutputFooter({
  output,
  shortened,
  t,
}: {
  readonly output: CodingSafeActivityToolOutput;
  readonly shortened: CodingSafeActivityOutputShortened | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (!output.truncated && shortened === undefined) return null;
  const { keptLines, totalLines } = shortened ?? {};
  return (
    <p className={styles.cmpCmdOutputFooter}>
      {shortened === undefined ? null : (
        <span>
          {keptLines === undefined || totalLines === undefined
            ? t("codingWorkbench.activity.commandRow.modelSawStart")
            : t("codingWorkbench.activity.commandRow.modelSaw", {
                kept: keptLines,
                total: totalLines,
              })}
        </span>
      )}
      {output.truncated ? <span>{t("codingWorkbench.activity.linesShortened")}</span> : null}
    </p>
  );
}

const CommandMessageMark = Icons.info;

/** The message a command handed the agent. The run status separately reports terminal failure. */
export function CommandError({
  text,
  t,
}: {
  readonly text: CodingSafeActivityToolText | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const captionId = useId();
  if (text === undefined) return null;
  return (
    <figure className={styles.cmpCmdError} aria-labelledby={captionId}>
      <figcaption className={styles.cmpToolBlockHead}>
        <span id={captionId} className={styles.cmpCmdErrorLabel}>
          <CommandMessageMark size={16} aria-hidden="true" />
          {t("codingWorkbench.activity.commandRow.error")}
        </span>
        <CopyButton what="error" text={copiedText(text, t)} />
      </figcaption>
      <pre className={styles.cmpCmdOutputText} translate="no">
        {text.text}
      </pre>
      {text.truncated ? (
        <p className={styles.cmpCmdOutputFooter}>{t("codingWorkbench.activity.textShortened")}</p>
      ) : null}
    </figure>
  );
}

type ToolActivityKind = "read" | "search" | "edit" | "command" | "git" | "web" | "plan" | "other";

const TOOL_ACTIVITY_KINDS: Readonly<Record<string, ToolActivityKind>> = {
  read: "read",
  keiko_workspace_read: "read",
  glob: "search",
  grep: "search",
  list: "search",
  keiko_repository_search: "search",
  keiko_workspace_discover: "search",
  keiko_skill_discover: "search",
  websearch: "search",
  edit: "edit",
  write: "edit",
  patch: "edit",
  keiko_changeset_edit: "edit",
  shell: "command",
  execute: "command",
  keiko_verification: "command",
  keiko_git_status: "git",
  keiko_git_diff: "git",
  keiko_git_stage: "git",
  keiko_git_commit: "git",
  keiko_git_push: "git",
  keiko_git_execute: "git",
  keiko_git_sync: "git",
  keiko_git_branch: "git",
  keiko_pull_request: "git",
  keiko_ci_status: "git",
  webfetch: "web",
  keiko_research_fetch: "web",
  todo: "plan",
  todowrite: "plan",
};

const TOOL_ACTIVITY_ORDER: readonly ToolActivityKind[] = [
  "read",
  "search",
  "edit",
  "command",
  "git",
  "web",
  "plan",
  "other",
];

/**
 * A group of finished steps in verbs, in a fixed order: "Read 3 files · Ran 2 commands". Each kind
 * counts its calls, so the summary says what the agent did rather than how many rows it folded.
 */
export function toolGroupSummary(
  tools: readonly { readonly tool: CodingSafeActivityTool; readonly count: number }[],
  t: CodingWorkbenchTranslate,
): string {
  const counts = new Map<ToolActivityKind, number>();
  for (const { tool, count } of tools) {
    const kind = Object.hasOwn(TOOL_ACTIVITY_KINDS, tool.tool)
      ? (TOOL_ACTIVITY_KINDS[tool.tool] ?? "other")
      : "other";
    counts.set(kind, (counts.get(kind) ?? 0) + count);
  }
  return TOOL_ACTIVITY_ORDER.flatMap((kind) => {
    const count = counts.get(kind);
    if (count === undefined) return [];
    return [
      count === 1
        ? t(`codingWorkbench.activity.group.${kind}.one`)
        : t(`codingWorkbench.activity.group.${kind}`, { count }),
    ];
  }).join(" · ");
}

/** How many of a feed's shell calls did not finish successfully, for the run's status line. */
export function failedCommandCount(feed: CodingSafeActivityFeed | null): number {
  if (feed?.availability !== "available") return 0;
  let count = 0;
  for (const turn of feed.turns) {
    for (const tool of turn.tools) {
      if (TOOL_ACTIVITY_KINDS[tool.tool] !== "command") continue;
      // A command that ran and failed or ran out of time; a block by Keiko, a tool's own error and
      // a stop each have their own words and are not a failed command.
      const origin = toolFailureOrigin(tool);
      if (origin === "command-failed" || origin === "timed-out") count += 1;
    }
  }
  return count;
}

/**
 * Arrow keys move between the timeline's step rows, Home and End to its first and last; Enter and
 * Space open a row through its own summary. Only rows the list currently renders are reachable.
 */
export function moveRowFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = ROW_KEYS[event.key];
  if (step === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
  const list = event.currentTarget.closest("[data-timeline-rows]");
  if (list === null) return;
  const rows = [...list.querySelectorAll<HTMLElement>("summary[data-timeline-row]")].filter(
    (row) => row === event.currentTarget || isShownRow(row),
  );
  const index = rows.indexOf(event.currentTarget);
  const target = rowAt(rows, index, step);
  if (target === undefined) return;
  event.preventDefault();
  target.focus();
}

// A row folded inside a closed group stays in the document once read, but is not on screen.
function isShownRow(summary: HTMLElement): boolean {
  let folding = summary.parentElement?.parentElement?.closest("details") ?? null;
  while (folding !== null) {
    if (!folding.open) return false;
    folding = folding.parentElement?.closest("details") ?? null;
  }
  return true;
}

type RowStep = -1 | 1 | "first" | "last";

function rowAt(
  rows: readonly HTMLElement[],
  index: number,
  step: RowStep,
): HTMLElement | undefined {
  if (step === "first") return rows[0];
  if (step === "last") return rows.at(-1);
  return rows[index + step];
}

const ROW_KEYS: Readonly<Partial<Record<string, RowStep>>> = {
  ArrowDown: 1,
  ArrowUp: -1,
  Home: "first",
  End: "last",
};
