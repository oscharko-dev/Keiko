/** Fixed provider reads used by the Git Delivery CI and journey projections. */
export type GitDeliveryObservationRead =
  | {
      readonly kind: "ci";
      readonly repository: string;
      readonly view:
        | "pull-request"
        | "branch"
        | "branch-protection"
        | "branch-rules"
        | "check-runs"
        | "commit-statuses"
        | "workflow-runs"
        | "reviews";
      readonly pull: string;
      readonly branch: string;
      readonly head: string;
      readonly page: number;
    }
  | {
      readonly kind: "failure";
      readonly repository: string;
      readonly view: "check-run" | "annotations" | "workflow-run" | "jobs";
      readonly id: number;
      readonly attempt: number;
      readonly page: number;
    }
  | { readonly kind: "workflow-repository"; readonly repository: string; readonly id: number }
  | {
      readonly kind: "workflow-revision";
      readonly workspaceRepository: string;
      readonly repository: string;
      readonly repositoryId: number;
      readonly ref: string;
    }
  | {
      readonly kind: "journey";
      readonly repository: string;
      readonly pull: number;
      readonly issue: number;
      readonly cursor: string | undefined;
    };

export const GIT_DELIVERY_JOURNEY_QUERY = `query KeikoJourneyObservation($owner:String!,$name:String!,$pr:Int!,$issue:Int!,$cursor:String){
  repository(owner:$owner,name:$name){nameWithOwner databaseId defaultBranchRef{name}
    issue(number:$issue){id number state closedAt repository{nameWithOwner}}
    pullRequest(number:$pr){id number url state isDraft baseRefName baseRefOid headRefName headRefOid
      mergedAt mergeCommit{oid} reviewDecision repository{nameWithOwner} headRepository{nameWithOwner}
      reviewThreads(first:100,after:$cursor){totalCount nodes{id isResolved} pageInfo{hasNextPage endCursor}}
    }
  }
}`;
