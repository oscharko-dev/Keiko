import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { repositoryRead } from "./everydayReadback.js";
import { nativeNumber } from "./everydayWire.js";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { resolveGitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

/** What a person approves when a draft release is published, and what is re-read before dispatch. */
export interface GitHubReleasePin {
  readonly id: number;
  readonly tag: string;
  readonly target: string;
  /** Covers tag, target, name, body and pre-release flag of this exact draft. */
  readonly digest: string;
}
interface Refused {
  readonly reason: GitHubReadRefusal;
}

const MAX_TARGET = 255;

/** The text a release carries as GitHub serves it; a missing name or body is the empty text. */
function optionalText(value: unknown): string | undefined {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : undefined;
}

function validTarget(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TARGET;
}

/** Name and body as GitHub serves them, with a missing text as the empty text. */
function releaseTexts(
  row: Readonly<Record<string, unknown>>,
): { readonly name: string; readonly body: string } | undefined {
  const name = optionalText(row.name);
  const body = optionalText(row.body);
  return name === undefined || body === undefined ? undefined : { name, body };
}

export function gitHubDraftRelease(
  body: unknown,
  repositoryId: number,
  id: number,
): GitHubReleasePin | undefined {
  const row = gitHubJsonObject(body);
  if (row?.id !== id || row.draft !== true || typeof row.prerelease !== "boolean") return undefined;
  const { tag_name: tag, target_commitish: target } = row;
  const texts = releaseTexts(row);
  if (texts === undefined || !isGitHubBranchName(tag) || !validTarget(target)) return undefined;
  const digest = sha256Hex(
    canonicalise({ repository: repositoryId, id, tag, target, ...texts, pre: row.prerelease }),
  );
  return { id, tag, target, digest };
}

/**
 * Reads the draft release the person is asked to publish, by the repository's immutable ID. A
 * release that is already published, or that is not this repository's, is not a draft to publish.
 */
export async function previewGitHubRelease(
  binding: GitHubReadBinding,
  args: CatalogJsonObject,
  read: GitHubReviewRead,
): Promise<GitHubReleasePin | Refused> {
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return { reason: "repository-outside-scope" };
  const id = args.releaseId;
  if (!nativeNumber(id)) return { reason: "invalid-arguments" };
  const response = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "releases/" + String(id))),
  );
  if ("reason" in response) return response;
  const draft = gitHubDraftRelease(response.body, repository.id, id);
  return draft ?? { reason: "invalid-arguments" };
}
