"use client";

import { useEffect, useRef, useState } from "react";
import type { CodingWorkbenchIssueBindingFailure } from "@oscharko-dev/keiko-contracts";
import {
  GITHUB_COM_WEB_URL,
  findGitHubIssueReferences,
  parseGitHubIssueReference,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { fetchGitRemotes, previewCodingWorkbenchIssue } from "@/lib/api";
import { codingWorkbenchIssueFailure } from "@/lib/coding-workbench-issue-errors";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { correlationIdOf } from "@/lib/client-error-summary";
import { UNKNOWN_REPOSITORY_ERROR_CODE } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { CodingWorkbenchIssueStartIntent } from "@/lib/coding-workbench-runtime-actions";

type IssueIntakeFailure =
  | CodingWorkbenchIssueBindingFailure
  | "unknown"
  | "read-transient-failure"
  | "unknown-repository"
  | "repository-not-connected"
  | "multiple-issues";
export type IssueIntakeState =
  | { readonly kind: "empty" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "failed";
      readonly failure: IssueIntakeFailure;
      readonly correlationId: string | undefined;
    };
type StartIssue = (issue: CodingWorkbenchIssueStartIntent | undefined) => void | Promise<void>;

function issueFailure(error: unknown): IssueIntakeFailure {
  if (typeof error !== "object" || error === null || !("code" in error)) return "unknown";
  if (error.code === "CODING_WORKBENCH_ISSUE_READ_TRANSIENT_FAILURE")
    return "read-transient-failure";
  if (error.code === "CODING_WORKBENCH_ISSUE_REPOSITORY_NOT_CONNECTED")
    return "repository-not-connected";
  if (error.code === UNKNOWN_REPOSITORY_ERROR_CODE) return "unknown-repository";
  return codingWorkbenchIssueFailure(error.code) ?? "unknown";
}

type PromptIssue = { readonly issueRef?: string; readonly qualifiedRef?: string };
type PromptReference = PromptIssue | { readonly failure: IssueIntakeFailure };
const URL_TRAILING_PUNCTUATION = new Set([")", "]", ".", ",", ";", "!", "?"]);

const PROMPT_PULL_NUMBER =
  /\b(?:pull[ -]?request|pr)[ \t]+(?:\([ \t]*)?(?:[a-z0-9._-]{1,63}\/[a-z0-9._-]{1,100})?#[1-9]\d{0,14}(?!\d)/giu;
const PULL_PATH = /^\/[a-z0-9._-]{1,63}\/[a-z0-9._-]{1,100}\/pull\/[1-9]\d{0,14}(?:[/?#]|$)/iu;
const ISSUE_OR_PULL_PATH = /\/(?:issues|pull)\//u;
const GITHUB_COM = /^https?:\/\/github\.com(?=\/)/iu;

function urlsIn(prompt: string): readonly string[] {
  return prompt.split(/[\s<>"`]/u).flatMap((token) => {
    const start = token.search(/https?:\/\//u);
    if (start < 0) return [];
    let end = token.length;
    while (end > start && URL_TRAILING_PUNCTUATION.has(token.charAt(end - 1))) end -= 1;
    return [token.slice(start, end)];
  });
}

/** Whether only the checkout's own GitHub server can tell if a link names an issue. */
function namesAnotherServer(prompt: string): boolean {
  return urlsIn(prompt).some((url) => !GITHUB_COM.test(url) && ISSUE_OR_PULL_PATH.test(url));
}

function pathOnGitHub(url: string, webUrl: string | undefined): string | undefined {
  if (GITHUB_COM.test(url)) return url.replace(GITHUB_COM, "");
  if (webUrl === undefined || !url.toLowerCase().startsWith(`${webUrl.toLowerCase()}/`))
    return undefined;
  return url.slice(webUrl.length);
}

function isIssueLink(url: string, webUrl: string | undefined, githubPodSelected: boolean): boolean {
  const path = pathOnGitHub(url, webUrl);
  if (path === undefined || (githubPodSelected && PULL_PATH.test(path))) return false;
  return ISSUE_OR_PULL_PATH.test(path);
}

/** `owner/repo#n` of an issue URL below any web root; an `owner/repo#n` reference is its own. */
function issueIdentity(reference: string): string {
  const [owner, repo, kind, number] = reference.split("/").slice(-4);
  return kind === "issues" ? `${String(owner)}/${String(repo)}#${String(number)}` : reference;
}

function linkedIssues(
  prompt: string,
  webUrl: string | undefined,
  githubPodSelected: boolean,
): ReadonlySet<string> | undefined {
  const links = new Set<string>();
  for (const url of urlsIn(prompt)) {
    if (!isIssueLink(url, webUrl, githubPodSelected)) continue;
    const root = GITHUB_COM.test(url) ? GITHUB_COM_WEB_URL : (webUrl ?? GITHUB_COM_WEB_URL);
    const parsed = parseGitHubIssueReference(url, { webUrl: root });
    if (!parsed.ok) return undefined;
    const { ownerAndRepo, issueNumber } = parsed.reference;
    links.add(`${root}/${ownerAndRepo.toLowerCase()}/issues/${String(issueNumber)}`);
  }
  return links;
}

function promptReference(
  input: string,
  webUrl: string | undefined,
  githubPodSelected: boolean,
): PromptReference {
  // A selected Pod handles explicit PR reads. The Workbench still resolves ordinary issue
  // references from the prompt against the active checkout before launching.
  const prompt = githubPodSelected ? input.replaceAll(PROMPT_PULL_NUMBER, " ") : input;
  const links = linkedIssues(prompt, webUrl, githubPodSelected);
  if (links === undefined) return { failure: "invalid-reference" };
  const refs = new Set<string>(links);
  const linked = new Set([...links].map(issueIdentity));
  // `owner/repo#n` names no server, so it goes to the server as written: the checkout's own.
  for (const reference of findGitHubIssueReferences(prompt, prompt.length)) {
    const named = `${reference.ownerAndRepo.toLowerCase()}#${String(reference.issueNumber)}`;
    if (!linked.has(named)) refs.add(named);
  }
  // #3629: a bare reference may sit in parentheses, "(#13)", like any other prose reference.
  for (const [, number] of prompt.matchAll(/(?:^|[\s(])#(\d{1,10})(?=$|[\s.,:;!?)])/gu)) {
    refs.add(`#${number}`);
  }
  if (refs.size > 1) return mixedReference(refs);
  const issueRef = [...refs][0];
  return issueRef === undefined ? {} : { issueRef };
}

function mixedReference(refs: ReadonlySet<string>): PromptReference {
  const bare = [...refs].find((ref) => ref.startsWith("#"));
  const qualified = [...refs].find((ref) => !ref.startsWith("#"));
  if (refs.size !== 2 || bare === undefined || qualified === undefined)
    return { failure: "multiple-issues" };
  if (!issueIdentity(qualified).endsWith(bare)) return { failure: "multiple-issues" };
  // Only the server-resolved checkout remote can tell whether these denote the same issue.
  return { issueRef: bare, qualifiedRef: qualified };
}

type CheckoutServer = { readonly webUrl: string | undefined };

function checkoutServerFromRemotes(
  response: Awaited<ReturnType<typeof fetchGitRemotes>>,
  readCorrelationId: string,
  publish: (state: IssueIntakeState) => void,
): CheckoutServer | undefined {
  // Without the remotes nobody can say what the link names: a run that silently ignored it would
  // start without the issue the person asked for. A plain folder has no server, so a link is text.
  if (!response.available && response.reason !== "not-a-repository") {
    reportIntakeFailure(undefined, readCorrelationId, publish);
    return undefined;
  }
  const origin = response.remotes.find((remote) => remote.name === "origin");
  if (origin?.githubUnavailable === true || (response.truncated && origin?.github === undefined)) {
    reportIntakeFailure(undefined, readCorrelationId, publish);
    return undefined;
  }
  return { webUrl: origin?.github?.webUrl };
}

/** The GitHub server this checkout belongs to, as Keiko's server decided it; absent on failure. */
async function readCheckoutServer(
  prompt: string,
  root: string,
  signal: AbortSignal,
  publish: (state: IssueIntakeState) => void,
): Promise<CheckoutServer | undefined> {
  if (!namesAnotherServer(prompt)) return { webUrl: undefined };
  publish({ kind: "loading" });
  const readCorrelationId = newClientCorrelationId();
  try {
    const response = await fetchGitRemotes(root.trim(), {
      signal,
      correlationId: readCorrelationId,
    });
    if (signal.aborted) return undefined;
    return checkoutServerFromRemotes(response, readCorrelationId, publish);
  } catch (error) {
    if (signal.aborted) return undefined;
    reportIntakeFailure(error, readCorrelationId, publish);
    return undefined;
  }
}

function reportIntakeFailure(
  error: unknown,
  requestCorrelationId: string,
  publish: (state: IssueIntakeState) => void,
): void {
  const failure = issueFailure(error);
  const correlationId = correlationIdOf(error) ?? requestCorrelationId;
  reportClientDiagnostic(`[keiko] coding workbench prompt issue failed: ${failure}`, {
    correlationId,
  });
  publish({ kind: "failed", failure, correlationId });
}

async function resolvePromptIssue(
  root: string,
  reference: PromptIssue & { readonly issueRef: string },
  controller: AbortController,
  publish: (state: IssueIntakeState) => void,
  start: StartIssue,
): Promise<void> {
  const previewCorrelationId = newClientCorrelationId();
  try {
    const response = await previewCodingWorkbenchIssue(
      { repositoryPath: root.trim(), issueRef: reference.issueRef },
      controller.signal,
      previewCorrelationId,
    );
    if (controller.signal.aborted) return;
    const qualified = reference.qualifiedRef;
    if (
      qualified !== undefined &&
      issueIdentity(qualified) !==
        `${response.preview.provenance.ownerAndRepo.toLowerCase()}#${String(response.preview.provenance.issueNumber)}`
    ) {
      reportClientDiagnostic("[keiko] coding workbench prompt issue refused: multiple-issues", {
        correlationId: previewCorrelationId,
        errorKind: "validation-failed",
        codingIssueOutcome: "multiple-issues",
      });
      publish({ kind: "failed", failure: "multiple-issues", correlationId: previewCorrelationId });
      return;
    }
    reportClientDiagnostic("[keiko] coding workbench prompt issue resolved", {
      correlationId: previewCorrelationId,
    });
    await start({
      issueRef: qualified ?? reference.issueRef,
      expectedIssueBindingDigest: response.binding.bindingDigest,
    });
    if (!controller.signal.aborted) publish({ kind: "empty" });
  } catch (error) {
    if (controller.signal.aborted) return;
    reportIntakeFailure(error, previewCorrelationId, publish);
  }
}

interface IssueIntakeController {
  readonly state: IssueIntakeState;
  readonly submit: (
    prompt: string,
    start: StartIssue,
    githubPodSelected?: boolean,
  ) => Promise<void>;
  readonly cancel: () => void;
}

export function useCodingWorkbenchIssueIntake(
  repositoryPath: string,
  scope: string,
): IssueIntakeController {
  const [state, setState] = useState<IssueIntakeState>({ kind: "empty" });
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    request.current?.abort();
    setState({ kind: "empty" });
    return (): void => request.current?.abort();
  }, [repositoryPath, scope]);
  const cancel = (): void => {
    request.current?.abort();
    setState({ kind: "empty" });
    reportClientDiagnostic("[keiko] coding workbench prompt issue cancelled");
  };
  const submit = async (
    prompt: string,
    start: StartIssue,
    githubPodSelected = false,
  ): Promise<void> => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const server = await readCheckoutServer(prompt, repositoryPath, controller.signal, setState);
    if (server === undefined || controller.signal.aborted) return;
    const reference = promptReference(prompt, server.webUrl, githubPodSelected);
    if ("failure" in reference) {
      reportClientDiagnostic(`[keiko] coding workbench prompt issue refused: ${reference.failure}`);
      setState({ kind: "failed", failure: reference.failure, correlationId: undefined });
      return;
    }
    setState({ kind: "empty" });
    if (reference.issueRef === undefined) {
      await start(undefined);
      return;
    }
    setState({ kind: "loading" });
    reportClientDiagnostic("[keiko] coding workbench prompt issue requested");
    await resolvePromptIssue(
      repositoryPath,
      { ...reference, issueRef: reference.issueRef },
      controller,
      setState,
      start,
    );
  };
  return { state, submit, cancel };
}
