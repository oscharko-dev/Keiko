import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { catalogJsonBytes } from "@oscharko-dev/keiko-tool-catalog";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubPullAudit, GitHubReviewAudit } from "./reviewAudit.js";
import type { mergedDecision } from "./reviewAuditWindow.js";

export const GITHUB_REVIEW_AUDIT = "github.review-audit";
/** The last page of the page-by-page audit. */
export const PAGE_MAX = 100;
const MAX_RESULT_BYTES = 60_000;

/** Body-free facts about one audit run. Counts and closed values only. */
export interface GitHubReviewAuditObservation {
  readonly outcome: "completed" | "refused";
  readonly reason?: GitHubReadRefusal | "internal" | "aborted";
  readonly pulls: number;
  readonly reviews: number;
  readonly follows: number;
  readonly lacks: number;
  readonly none: number;
  readonly templates: number;
  readonly truncated: boolean;
  /** A windowed audit adds its counts so far: merged decisions, distinct reviewers, completeness. */
  readonly windowed?: true;
  readonly merged?: number;
  readonly approved?: number;
  readonly changesRequested?: number;
  readonly noApproval?: number;
  readonly unverified?: number;
  readonly reviewers?: number;
  readonly complete?: boolean;
  /** Pull requests whose reviews were not all read, and of those, how many a reviewer filter could not place. */
  readonly reviewsIncomplete?: number;
  readonly reviewerUnknown?: number;
  /** Merged pull requests whose decision by an account without write access was set aside. */
  readonly outsideDecisions?: number;
  /**
   * Pull requests whose dismissal events could not be read completely, by reason: the read was
   * refused, held more pages than the bound, or had a row that could not be read. Each makes the
   * pull request's merge decision unverified when it depended on a dismissal.
   */
  readonly dismissalsRefused?: number;
  readonly dismissalsPageBound?: number;
  readonly dismissalsUnreadable?: number;
}

/** The facts every result carries: a page audit says which page and where it goes on. */
function resultBase(
  audit: GitHubReviewAudit,
  facts: Parameters<typeof resultData>[1],
): Readonly<Record<string, unknown>> {
  const { windowed } = facts;
  const page =
    windowed === undefined
      ? {
          page: facts.page,
          ...(facts.more && facts.page < PAGE_MAX ? { nextPage: facts.page + 1 } : {}),
          truncated: audit.truncated || (facts.more && facts.page >= PAGE_MAX),
        }
      : {};
  return {
    operation: GITHUB_REVIEW_AUDIT,
    outcome: "succeeded",
    repository: facts.repository,
    ...page,
    totals: audit.totals,
    pullsOmitted: audit.pullsOmitted,
    templateCount: facts.templates,
    untrusted: true,
    ...windowed?.extra,
  };
}

export function resultData(
  audit: GitHubReviewAudit,
  facts: {
    readonly repository: string;
    readonly page: number;
    readonly more: boolean;
    readonly templates: number;
    /** A windowed audit: its rows, its own counts and where it continues. */
    readonly windowed?: {
      readonly pulls: readonly WindowedPull[];
      readonly extra: Readonly<Record<string, unknown>>;
    };
  },
): CatalogJsonObject {
  const base = resultBase(audit, facts);
  const pulls = facts.windowed?.pulls ?? audit.pulls;
  // The audit holds only JSON values; the cast states that for the catalog's JSON type.
  const full = { ...base, pulls, detailOmitted: false } as unknown as CatalogJsonObject;
  if (catalogJsonBytes(full) <= MAX_RESULT_BYTES) return full;
  const lean = {
    ...base,
    pulls: pulls.map(withoutReviews),
    detailOmitted: true,
    truncated: true,
  } as unknown as CatalogJsonObject;
  if (catalogJsonBytes(lean) <= MAX_RESULT_BYTES) return lean;
  // Without section names a pull request is a few counts and one template name: thirty of them
  // always fit, so the verdicts survive even when every pull request lacks long section names.
  return {
    ...base,
    pulls: pulls.map((pull) => withoutSectionNames(withoutReviews(pull))),
    detailOmitted: true,
    truncated: true,
  } as unknown as CatalogJsonObject;
}

/** A pull request audit of a window also says whether it was merged and how it stood then. */
export type WindowedPull = GitHubPullAudit & {
  readonly merged?: boolean;
  readonly decision?: ReturnType<typeof mergedDecision>;
};

/** The pull request audit without its reviews, kept per verdict so `lacking` stays reachable. */
type LeanPull = WindowedPull extends infer Pull
  ? Pull extends WindowedPull
    ? Omit<Pull, "reviews">
    : never
  : never;

function withoutReviews({ reviews: _reviews, ...pull }: WindowedPull): LeanPull {
  return pull;
}

function withoutSectionNames(pull: LeanPull): LeanPull {
  return pull.status === "lacks"
    ? { ...pull, lacking: [], lackingTruncated: pull.lacking.length > 0 || pull.lackingTruncated }
    : pull;
}

export function observation(
  audit: GitHubReviewAudit,
  templates: number,
): GitHubReviewAuditObservation {
  const { totals } = audit;
  return {
    outcome: "completed",
    pulls: totals.pulls,
    reviews: totals.reviewsConsidered,
    follows: totals.follows,
    lacks: totals.lacks,
    none: totals.none,
    templates,
    truncated: audit.truncated,
  };
}
