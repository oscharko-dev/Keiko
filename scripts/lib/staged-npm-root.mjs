export const STAGED_ROOT_NAME = /^npm-root-release-([1-9]\d*)$/u;

/**
 * The staged npm root of the stable tag build: the unexpired `npm-root-release-<attempt>` artifact
 * of the newest attempt that staged one. Its identity, its attempt and the job that produced it are
 * verified afterwards by qualifiedNpmArtifactSet; ambiguity refuses.
 */
export function stagedNpmRootArtifact(artifacts, run) {
  const staged = (Array.isArray(artifacts) ? artifacts : []).filter(
    (artifact) =>
      artifact?.expired === false &&
      Number(STAGED_ROOT_NAME.exec(String(artifact.name))?.[1]) <= run.run_attempt,
  );
  const newest = Math.max(
    ...staged.map((artifact) => Number(STAGED_ROOT_NAME.exec(artifact.name)[1])),
  );
  const matches = staged.filter(
    (artifact) => Number(STAGED_ROOT_NAME.exec(artifact.name)[1]) === newest,
  );
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id) || matches[0].id <= 0) {
    throw new Error("the stable tag build has no unique staged npm root artifact");
  }
  return matches[0];
}
