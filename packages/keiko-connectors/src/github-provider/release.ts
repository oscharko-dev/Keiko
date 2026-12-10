import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { repositoryRead } from "./requests.js";
import { nativeNumber } from "./everydayWire.js";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { resolveGitHubRepository, unresolvedGitHubRepositoryReason } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

/** A file attached to a draft: publishing the release makes it downloadable. */
interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  /** GitHub's content digest (`sha256:…`) where it reports one. */
  readonly digest: string | null;
  readonly state: string;
}

/** What a person approves when a draft release is published, and what is re-read before dispatch. */
export interface GitHubReleasePin {
  readonly id: number;
  readonly tag: string;
  readonly target: string;
  readonly title: string;
  readonly body: string;
  readonly prerelease: boolean;
  /** Every file the draft carries, by ID: an added, removed or replaced file changes the digest. */
  readonly assets: readonly GitHubReleaseAsset[];
  /** The commit the published tag names: where the tag already is, or the target's head now. */
  readonly commit: string;
  /** The tag exists already, so publishing leaves it where it is. */
  readonly tagExists: boolean;
  /** Covers every field above of this exact draft. */
  readonly digest: string;
}
type GitHubReleaseDraft = Omit<GitHubReleasePin, "commit" | "tagExists" | "digest">;
interface Refused {
  readonly reason: GitHubReadRefusal;
}

const MAX_TARGET = 255;
/** GitHub accepts at most 1,000 files on one release. */
const MAX_ASSETS = 1000;
const BAD: Refused = { reason: "github-response-unavailable" };

/** The text a release carries as GitHub serves it; a missing name or body is the empty text. */
function optionalText(value: unknown): string | undefined {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : undefined;
}

function validTarget(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TARGET;
}

function sizeOf(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function releaseAsset(value: unknown): GitHubReleaseAsset | undefined {
  const row = gitHubJsonObject(value);
  if (row === undefined || !nativeNumber(row.id) || !sizeOf(row.size)) return undefined;
  const { name, state } = row;
  const digest = row.digest ?? null;
  if (typeof name !== "string" || name.length === 0 || typeof state !== "string") return undefined;
  if (digest !== null && typeof digest !== "string") return undefined;
  return { id: row.id, name, size: row.size, digest, state };
}

/** The files GitHub lists on the draft, ordered by ID; an unreadable list is no list at all. */
function releaseAssets(value: unknown): readonly GitHubReleaseAsset[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_ASSETS) return undefined;
  const assets = value.map(releaseAsset);
  if (!assets.every((asset): asset is GitHubReleaseAsset => asset !== undefined)) return undefined;
  return [...assets].sort((left, right) => left.id - right.id);
}

/** The draft as GitHub serves it, with a missing name or body as the empty text. */
function gitHubDraftRelease(body: unknown, id: number): GitHubReleaseDraft | undefined {
  const row = gitHubJsonObject(body);
  if (row?.id !== id || row.draft !== true || typeof row.prerelease !== "boolean") return undefined;
  const { tag_name: tag, target_commitish: target } = row;
  const title = optionalText(row.name);
  const text = optionalText(row.body);
  const assets = releaseAssets(row.assets);
  if (title === undefined || text === undefined || assets === undefined) return undefined;
  if (!isGitHubBranchName(tag) || !validTarget(target)) return undefined;
  return { id, tag, target, title, body: text, prerelease: row.prerelease, assets };
}

function refPath(kind: "tags" | "heads", name: string): string {
  return `git/ref/${kind}/${name.split("/").map(encodeURIComponent).join("/")}`;
}

type Ref = { readonly type: unknown; readonly sha: unknown } | "absent" | Refused;

async function readRef(read: GitHubReviewRead, repositoryId: number, path: string): Promise<Ref> {
  const result = await read(repositoryRead(repositoryId, path));
  if (result.kind === "response" && result.status === 404) return "absent";
  const reply = gitHubReviewReadReply(result);
  if ("reason" in reply) return reply;
  const object = gitHubJsonObject(gitHubJsonObject(reply.body)?.object);
  return object === undefined ? BAD : { type: object.type, sha: object.sha };
}

/** An annotated tag names its commit one object further. */
async function peeledTag(
  read: GitHubReviewRead,
  repositoryId: number,
  ref: { readonly type: unknown; readonly sha: unknown },
): Promise<string | Refused> {
  if (ref.type === "commit" && isGitObjectId(ref.sha)) return ref.sha;
  if (ref.type !== "tag" || !isGitObjectId(ref.sha)) return BAD;
  const tag = await readRef(read, repositoryId, "git/tags/" + ref.sha);
  if (typeof tag === "string" || "reason" in tag) return typeof tag === "string" ? BAD : tag;
  return tag.type === "commit" && isGitObjectId(tag.sha) ? tag.sha : BAD;
}

/** The commit a tag names now, through an annotated tag; nothing when it cannot be read. */
export async function gitHubTagCommit(
  read: GitHubReviewRead,
  repositoryId: number,
  tag: string,
): Promise<string | undefined> {
  if (!isGitHubBranchName(tag)) return undefined;
  const ref = await readRef(read, repositoryId, refPath("tags", tag));
  if (ref === "absent" || "reason" in ref) return undefined;
  const commit = await peeledTag(read, repositoryId, ref);
  return typeof commit === "string" ? commit : undefined;
}

/** Where a new tag would be created: a commit target as it is, a branch at its head now. */
async function targetCommit(
  read: GitHubReviewRead,
  repositoryId: number,
  target: string,
): Promise<string | Refused> {
  if (/^[0-9a-f]{40}$/u.test(target)) return target;
  if (!isGitHubBranchName(target)) return { reason: "invalid-arguments" };
  const head = await readRef(read, repositoryId, refPath("heads", target));
  if (head === "absent") return { reason: "invalid-arguments" };
  if ("reason" in head) return head;
  return head.type === "commit" && isGitObjectId(head.sha) ? head.sha : BAD;
}

/** The commit the published release's tag names, and whether that tag exists already. */
async function releaseCommit(
  read: GitHubReviewRead,
  repositoryId: number,
  draft: GitHubReleaseDraft,
): Promise<{ readonly commit: string; readonly tagExists: boolean } | Refused> {
  const tag = await readRef(read, repositoryId, refPath("tags", draft.tag));
  if (tag === "absent") {
    const commit = await targetCommit(read, repositoryId, draft.target);
    return typeof commit === "string" ? { commit, tagExists: false } : commit;
  }
  if ("reason" in tag) return tag;
  const commit = await peeledTag(read, repositoryId, tag);
  return typeof commit === "string" ? { commit, tagExists: true } : commit;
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
  if (repository === undefined)
    return { reason: unresolvedGitHubRepositoryReason(args.repository) };
  const id = args.releaseId;
  if (!nativeNumber(id)) return { reason: "invalid-arguments" };
  const response = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "releases/" + String(id))),
  );
  if ("reason" in response) return response;
  const draft = gitHubDraftRelease(response.body, id);
  if (draft === undefined) return { reason: "invalid-arguments" };
  const pinned = await releaseCommit(read, repository.id, draft);
  if ("reason" in pinned) return pinned;
  const fields = { ...draft, ...pinned };
  return { ...fields, digest: sha256Hex(canonicalise({ repository: repository.id, ...fields })) };
}
