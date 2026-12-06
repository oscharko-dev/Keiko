import { GIT_DELIVERY_JOURNEY_QUERY } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  assertJourneyTarget,
  type GitJourneyReadTarget,
} from "../../../../packages/keiko-tools/src/git-journey-read-target.js";

/** Fixed read-only GraphQL selection; bodies, users and commands have no query field. */
export function buildGitJourneyReadArgv(
  target: GitJourneyReadTarget,
  cursor: string | undefined,
): readonly string[] {
  assertJourneyTarget(target);
  if (cursor !== undefined && !/^[A-Za-z0-9_+/=-]{1,512}$/u.test(cursor))
    throw new TypeError("Invalid journey pagination cursor");
  const [owner, name] = target.repository.split("/");
  return [
    "api",
    "--hostname",
    "github.com",
    "--method",
    "POST",
    "graphql",
    "-f",
    `query=${GIT_DELIVERY_JOURNEY_QUERY}`,
    "-f",
    `owner=${owner ?? ""}`,
    "-f",
    `name=${name ?? ""}`,
    "-F",
    `pr=${String(target.prNumber)}`,
    "-F",
    `issue=${String(target.issueNumber)}`,
    ...(cursor === undefined ? [] : ["-f", `cursor=${cursor}`]),
  ];
}
