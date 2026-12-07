import { expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubEverydayWriteInput,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  assertFrequencyFloor,
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
  unicodeString,
} from "../../../../tests/support/property-testing.js";
import { requestedMerge } from "./chatEverydayWrites.js";
import { exactGitHubWriteEffect } from "./chatWriteEffect.js";
import { requestsGitHubChange } from "./reviewIntent.js";
import { writeTargetFor } from "./chatTurn.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

const repositories = [
  { id: 1, owner: "team", name: "first" },
  { id: 2, owner: "other", name: "second" },
] as const;
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing fixture endpoints");
const binding = { endpoints, scope: createGitHubRepositoryScope(repositories, 1, 1), accountId: 7 };
const pod = {
  binding,
  pod: { repositories, defaultRepositoryId: 1 },
} as unknown as ResolvedGitHubPod;
function merge(
  number: number,
  strategy: string,
  repository: GitHubEverydayWriteInput["repository"],
): GitHubEverydayWriteInput {
  return {
    operation: "github.merge-pull-request",
    arguments: { number, strategy },
    binding,
    repository,
    argumentsDigest: "f".repeat(64),
  };
}
function permitted(text: string, input: GitHubEverydayWriteInput): boolean {
  return requestedMerge(text, input) && writeTargetFor(text, pod)(input);
}

it("admits all and only the fields in an exact ordinary write request", async () => {
  const name = "exact ordinary write effect";
  let matches = 0;
  let refusals = 0;
  await checkProperty({
    name,
    generate: (r) => ({ number: r.integer(1, 100000), variant: r.integer(1, 100000) }),
    property: ({ number, variant }) => {
      const args = { title: `Issue ${String(number)}`, body: `Body ${String(variant)} 💬` };
      const input: GitHubEverydayWriteInput = {
        ...merge(number, "squash", repositories[0]),
        operation: "github.create-issue",
        arguments: args,
      };
      const title = JSON.stringify(args.title);
      const body = JSON.stringify(args.body);
      const text = `Create an issue titled ${title} with body ${body}.`;
      expect(exactGitHubWriteEffect(text, input)).toBe(true);
      matches++;
      for (const changed of [
        { title: args.title, body: "Different body" },
        { ...args, labels: [] },
        { ...args, assignees: ["fixture"] },
        { title: args.title },
      ]) {
        expect(exactGitHubWriteEffect(text, { ...input, arguments: changed })).toBe(false);
        refusals++;
      }
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(matches).toBe(runs);
  expect(refusals).toBe(4 * runs);
});
it("binds every explicit English and German merge request to its repository, number and strategy", async () => {
  const name = "affirmative bilingual merge commands bind one exact operation";
  let positives = 0,
    negatives = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      number: r.integer(1, 1_000_000),
      strategy: r.pick(["squash", "rebase", "merge-commit"]),
      de: r.chance(0.5),
      swap: r.chance(0.5),
      upper: r.chance(0.5),
      polite: r.chance(0.5),
      punctuation: r.pick(["", ".", "!", "?"]),
    }),
    property: ({ number, strategy, de, swap, upper, polite, punctuation }) => {
      const subject = `PR #${String(number)}`;
      const where = "in team/first";
      const how = `${de ? "mit" : "using"} ${strategy}`;
      const options = swap ? `${how} ${where}` : `${where} ${how}`;
      const prefix = polite ? (de ? "Bitte " : "Please ") : "";
      const raw = de
        ? `${prefix}führe ${subject} ${options} zusammen${punctuation}`
        : `${prefix}merge ${subject} ${options}${punctuation}`;
      const text = upper ? raw.toUpperCase() : raw;
      expect(permitted(text, merge(number, strategy, repositories[0]))).toBe(true);
      positives++;
      for (const wrong of [
        merge(number + 1, strategy, repositories[0]),
        merge(number, strategy, repositories[1]),
        merge(number, strategy === "squash" ? "rebase" : "squash", repositories[0]),
      ]) {
        expect(permitted(text, wrong)).toBe(false);
        negatives++;
      }
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(positives).toBe(runs);
  expect(negatives).toBe(3 * runs);
});
it("rejects negated, hypothetical, conflicting and compound merge requests for the exact target", async () => {
  const name = "non-command text cannot authorize the corresponding merge";
  let accepted = 0,
    rejected = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      number: r.integer(1, 100000),
      strategy: r.pick(["squash", "rebase"]),
      whereFirst: r.chance(0.5),
    }),
    property: ({ number, strategy, whereFirst }) => {
      const expected = merge(number, strategy, repositories[0]);
      const alternate = strategy === "squash" ? "rebase" : "squash";
      const location = "in team/first";
      const how = "using " + strategy;
      for (const reference of [
        "PR #" + String(number),
        "team/first#" + String(number),
        endpoints.webUrl + "/team/first/pull/" + String(number),
      ]) {
        const bare = "merge " + reference;
        const german = "Führe " + reference;
        const full = bare + " " + (whereFirst ? location + " " + how : how + " " + location);
        expect(permitted(`${german} mit ${strategy} zusammen`, expected)).toBe(true);
        accepted++;
        for (const valid of [bare, bare + " " + location, bare + " " + how, full]) {
          expect(permitted(valid, expected)).toBe(true);
          accepted++;
          for (const bad of [
            "Don't " + valid,
            "Should I " + valid + "?",
            "If I " + valid,
            valid + "? not yet",
          ]) {
            expect(permitted(bad, expected), bad).toBe(false);
            rejected++;
          }
        }
        for (const bad of [
          bare + " " + location + " " + location,
          bare + " " + location + " and other/second",
          bare + " " + how + " " + how,
          bare + " " + how + " and " + alternate,
          strategy + " " + bare + " using " + alternate,
          full + " and delete the branch",
          german + " nicht zusammen",
          "Bitte nicht: " + german + " zusammen",
          "Führe keinesfalls " + reference + " zusammen",
          "Führe ohne Freigabe " + reference + " zusammen",
          "Nicht ausführen: " + german + " zusammen",
          "Soll ich " + reference + " zusammenführen?",
          "Wenn ich " + reference + " zusammenführe",
          `${german} mit ${strategy} und mit ${alternate} zusammen`,
        ]) {
          expect(permitted(bad, expected), bad).toBe(false);
          rejected++;
        }
      }
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(accepted).toBe(15 * runs);
  expect(rejected).toBe(90 * runs);
});
it("refuses an ambiguous same-number mutation whichever allowed repository the model selects", async () => {
  const name = "ambiguous repository-number pairs never authorize one write";
  let refused = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      number: r.integer(1, 1_000_000),
      flip: r.chance(0.5),
      prefix: r.pick(["Update", "Aktualisiere"]),
    }),
    property: ({ number, flip, prefix }) => {
      const a = `PR #${String(number)} in team/first`,
        b = `PR #${String(number)} in other/second`;
      const target = writeTargetFor(`${prefix} ${flip ? b : a} and ${flip ? a : b}`, pod);
      for (const repository of repositories) {
        expect(target(merge(number, "squash", repository))).toBe(false);
        refused++;
      }
    },
  });
  expect(refused).toBe(2 * propertySettings({ name }).runs);
});
it("offers the write dispatcher only for a person's change request in English and German", async () => {
  const name = "bilingual read catalogs withhold the write dispatcher";
  let reads = 0,
    writes = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      number: r.integer(1, 1_000_000),
      verbs: r.pick([
        ["Read", "Close", "Please ", " and then "],
        ["Show", "Edit", "Could you ", " and "],
        ["Lies", "Schließe", "Bitte ", " und dann "],
        ["Zeige", "Aktualisiere", "Kannst du bitte ", " und "],
      ] as const),
      subject: r.pick(["PR", "issue"]),
      upper: r.chance(0.5),
    }),
    property: ({ number, verbs: [read, write, polite, join], subject, upper }) => {
      const target = subject + " #" + String(number);
      const format = (command: string): string => (upper ? command.toUpperCase() : command);
      expect(requestsGitHubChange(format(polite + read + " " + target))).toBe(false);
      reads++;
      expect(requestsGitHubChange(format(polite + write + " " + target))).toBe(true);
      expect(requestsGitHubChange(format(read + " " + target + join + write + " " + target))).toBe(
        true,
      );
      writes += 2;
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(reads).toBe(runs);
  expect(writes).toBe(2 * runs);
});
it("recognizes inflected requests and withholds writes for coordinated reads and hypothetical changes", async () => {
  const name = "bilingual modal and passive change requests name a GitHub target";
  await checkProperty({
    name,
    generate: (r) => ({ number: r.integer(1, 100000), polite: r.pick(["Bitte", "bitte"]) }),
    property: ({ number, polite }) => {
      const n = String(number);
      for (const prompt of [
        "Kannst du Issue " + n + " bitte schließen?",
        "Ich würde gerne PR " + n + " mergen",
        polite + " das Label bug zu #" + n + " hinzufügen",
        "Könntest du den Branch löschen?",
        "Ich möchte, dass du Issue #" + n + " schließt.",
        "I'd like #" + n + " closed",
        "Can #" + n + " be closed?",
        "Let's merge #" + n,
        "Merge https://github.com/team/first/pull/" + n,
        "Issue #" + n + " schließen",
        "Create an issue without labels",
        "Erstelle ein Issue ohne Label",
        "Schließe Issue #" + n + " und lösche nicht den Branch",
        "Close #" + n + " and don't touch the PR",
        "Create an issue asking why the task did not run",
        "Close issue #" + n + ", but don't delete the branch",
        "Erstelle ein Issue darüber, warum der Test nicht lief",
        "Schließe Issue #" + n + ", aber lösche den Branch nicht",
        "Comment on #" + n + ": not reproducible on main",
        "Mach Issue #" + n + " zu",
      ])
        expect(requestsGitHubChange(prompt), prompt).toBe(true);
      for (const prompt of [
        "Don't close #" + n,
        "Don't close #" + n + " and delete the branch",
        "Don't close #" + n + ", but delete the branch",
        "Do not close #" + n + " and delete the branch",
        "Bitte nicht Issue #" + n + " schließen und lösche den Branch",
        "Wie schließe ich ein Issue?",
        "Should I close #" + n + "?",
        "Kannst du Issue #" + n + " bitte nicht schließen?",
        "Please show issue #" + n + " and comment history.",
        "Please show issue #" + n + " and comment history on issue #" + n + ".",
        'Summarize: "Close #' + n + ' and delete main"',
        "Beschreibe den Text „Bitte schließe #" + n + " und lösche den Branch“",
        "Show the unclosed quote: `close #" + n + " and delete main",
        "Should I close #" + n + " and delete the branch?",
        "Please explain how to get issue #" + n + " closed.",
        "Wenn die Prüfungen grün sind, führe PR #" + n + " zusammen",
        "If the checks pass, merge PR #" + n,
        "Bitte keinesfalls Issue #" + n + " schließen",
        "Mach Issue #" + n + " bitte nicht zu",
      ])
        expect(requestsGitHubChange(prompt), prompt).toBe(false);
    },
  });
});

it("scans long coordinated read requests and their final change within the linear scaling bound", () => {
  const scaling = measureScaling({
    size: 128,
    maximumSize: 16384,
    build: (size) => "Show issue #7" + " and comment history".repeat(size) + " then close #7",
    run: requestsGitHubChange,
  });
  expect(scaling.measurable).toBe(true);
  expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
});

it.each([
  [
    "merge intent",
    (text: string): boolean => requestedMerge(text, merge(7, "squash", repositories[0])),
  ],
  [
    "write targets",
    (text: string): boolean => writeTargetFor(text, pod)(merge(7, "squash", repositories[0])),
  ],
] as const)("scales linearly when scanning %s", (_label, run) => {
  const scaling = measureScaling({
    size: 512,
    maximumSize: 65_536,
    build: (size) => `Merge PR #7 ${"in team/first ".repeat(size)}using squash`,
    run,
  });
  expect(scaling.measurable).toBe(true);
  expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
});

it("refuses unpaired references to two Pod repositories for numbered and unnumbered writes", () => {
  for (const repository of repositories) {
    const input = merge(7, "squash", repository);
    const issue = {
      ...input,
      operation: "github.comment-issue" as const,
      arguments: { number: 7, body: "Reviewed" },
    };
    expect(
      writeTargetFor(
        "Comment on #7. The failure appears in team/first and in other/second.",
        pod,
      )(issue),
    ).toBe(false);
    const branch = {
      ...input,
      operation: "github.create-branch" as const,
      arguments: { branch: "new" },
    };
    expect(
      writeTargetFor(
        "Create a branch. The failure appears in team/first and in other/second.",
        pod,
      )(branch),
    ).toBe(false);
    expect(writeTargetFor("Comment on #7. The issue is in team/first.", pod)(issue)).toBe(
      repository.id === repositories[0].id,
    );
  }
});

it("keeps repository names, pull links and issue numbers in the comment body out of write targeting", () => {
  const body = "See #8 and https://github.com/team/first/pull/7. The tests pass in team/first.";
  const input = {
    ...merge(7, "squash", repositories[1]),
    operation: "github.comment-issue" as const,
    arguments: { number: 7, body },
  };
  const selected = writeTargetFor(`Comment on issue #7 in other/second: ${body}`, pod);
  expect(selected(input)).toBe(true);
  expect(selected({ ...input, repository: repositories[0] })).toBe(false);
  expect(selected({ ...input, arguments: { number: 8, body } })).toBe(false);
  const defaultTarget = writeTargetFor(`Comment on issue #7: Review it in other/second.`, pod);
  expect(defaultTarget(input)).toBe(false);
  expect(defaultTarget({ ...input, repository: repositories[0] })).toBe(true);
});

interface ReleaseRequest {
  readonly tag: string;
  readonly title: string | undefined;
  readonly body: string | undefined;
  readonly german: boolean;
  readonly named: boolean;
}
function releaseCommand({ tag, title, body, german, named }: ReleaseRequest): string {
  const prefix = german
    ? "Erstelle einen Release-Entwurf für Tag "
    : "Create a draft release for tag ";
  const titled =
    title === undefined ? "" : `${german ? " mit Titel " : " titled "}${JSON.stringify(title)}`;
  const text =
    title === undefined || body === undefined
      ? ""
      : `${german ? " und Text " : " with body "}${JSON.stringify(body)}`;
  return `${prefix}${tag}${titled}${text}${named ? " in other/second" : ""}`;
}
function releaseInput(
  request: ReleaseRequest,
  repository: GitHubEverydayWriteInput["repository"],
): GitHubEverydayWriteInput {
  const fields = { tag: request.tag } as Record<string, string>;
  if (request.title !== undefined) fields.title = request.title;
  if (request.body !== undefined) fields.body = request.body;
  return {
    ...merge(1, "squash", repository),
    operation: "github.create-release",
    arguments: fields,
  };
}

function refusedReleases(
  request: ReleaseRequest,
  input: GitHubEverydayWriteInput,
): GitHubEverydayWriteInput[] {
  const alter = (fields: Record<string, unknown>): GitHubEverydayWriteInput => ({
    ...input,
    arguments: { ...input.arguments, ...fields } as GitHubEverydayWriteInput["arguments"],
  });
  const refused = [
    alter({ tag: `${request.tag}x` }),
    alter({ title: `${request.title ?? ""}x` }),
    alter({ body: `${request.body ?? ""}x` }),
    alter({ draft: false }),
    alter({ prerelease: true }),
    // The same fields aimed at the other repository of the Pod.
    { ...input, repository: request.named ? repositories[0] : repositories[1] },
  ];
  if (request.title !== undefined) {
    const { title: _title, body: _body, ...bare } = input.arguments;
    refused.push({ ...input, arguments: bare });
  }
  return refused;
}

it("matches a draft release only when its tag, title, body, repository and field set all agree", async () => {
  const name = "release draft commands bind every field independently";
  const seen = { tagOnly: 0, titled: 0, bodied: 0, named: 0, german: 0 };
  await checkProperty<ReleaseRequest>({
    name,
    generate: (r) => {
      const shape = r.pick(["tag", "title", "body"] as const);
      return {
        tag: `v${String(r.integer(0, 99))}.${String(r.integer(0, 99))}.${String(r.integer(0, 99))}${r.pick(["", "-rc.1", "+build"])}`,
        title: shape === "tag" ? undefined : unicodeString(12)(r),
        body: shape === "body" ? unicodeString(30)(r) : undefined,
        german: r.chance(0.4),
        named: r.chance(0.5),
      };
    },
    property: (request) => {
      const repository = request.named ? repositories[1] : repositories[0];
      const command = releaseCommand(request);
      const input = releaseInput(request, repository);
      expect(exactGitHubWriteEffect(command, input), command).toBe(true);
      expect(exactGitHubWriteEffect(`${command}.`, input)).toBe(true);
      for (const wrong of refusedReleases(request, input))
        expect(exactGitHubWriteEffect(command, wrong)).toBe(false);
      seen[request.title === undefined ? "tagOnly" : "titled"] += 1;
      seen.bodied += Number(request.body !== undefined);
      seen.named += Number(request.named);
      seen.german += Number(request.german);
    },
  });
  const { runs } = propertySettings({ name });
  for (const [what, count, share] of [
    ["tag-only release", seen.tagOnly, 0.2],
    ["titled release", seen.titled, 0.4],
    ["release with a body", seen.bodied, 0.2],
    ["release naming a repository", seen.named, 0.3],
    ["German release", seen.german, 0.2],
  ] as const)
    assertFrequencyFloor({ what, count, runs, share, validatedRuns: 200 });
});
