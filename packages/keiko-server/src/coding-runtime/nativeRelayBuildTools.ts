// Gradle and the Maven wrapper behind a repository manager (#4931). A Coding run has its own home,
// so the person's init scripts and environment are not there, and their logins must never be. When
// the person's Maven settings name a mirror for everything, both tools read through that same relay
// binding with the run's capability: one Nexus entry serves all of them.

import { repositoryRelayBaseUrl } from "../repository-relay/repositoryCredentialRelay.js";
import { RELAY_MAVEN_USERNAME, type BoundMavenRepository } from "./nativeRepositoryRelayBinding.js";

function mirrorPatterns(repository: BoundMavenRepository): readonly string[] {
  return (repository.mirrorOf ?? "").split(",").map((pattern) => pattern.trim());
}

/** Whether the mirror stands for Maven Central, where the Maven wrapper's distribution lives. */
function mirrorsCentral(repository: BoundMavenRepository): boolean {
  const patterns = mirrorPatterns(repository);
  if (patterns.includes("!central")) return false;
  return patterns.some((pattern) => ["*", "external:*", "central"].includes(pattern));
}

/**
 * Whether the mirror stands for every remote repository. One that names Central only, or excludes a
 * repository, must not take over a Gradle build's other repositories.
 */
function mirrorsEveryRepository(repository: BoundMavenRepository): boolean {
  const patterns = mirrorPatterns(repository);
  if (patterns.some((pattern) => pattern.startsWith("!"))) return false;
  return patterns.some((pattern) => pattern === "*" || pattern === "external:*");
}

// Relay URLs and capabilities are Keiko's own values from a URL-safe alphabet; quoting guards the
// script should that ever change.
function groovyString(value: string): string {
  const backslash = String.raw`\\`;
  const quote = String.raw`\'`;
  return `'${value.replaceAll("\\", backslash).replaceAll("'", quote)}'`;
}

/** The run's init script, or undefined when no bound mirror stands for every repository. */
export function gradleRelayInitScript(
  origin: string,
  maven: readonly BoundMavenRepository[],
): string | undefined {
  const mirror = maven.find(mirrorsEveryRepository);
  if (mirror === undefined) return undefined;
  const url = groovyString(repositoryRelayBaseUrl(origin, mirror.relayId));
  return `// Written by Keiko for this run: Maven repositories are read through its relay.
def keikoUrl = ${url}
def settingsObjects = gradle.services.get(org.gradle.api.model.ObjectFactory)
// Local repositories (mavenLocal, a folder in the project) stay as the build names them.
def keikoUse = { repository ->
    if (repository instanceof org.gradle.api.artifacts.repositories.MavenArtifactRepository &&
            repository.url?.scheme in ['http', 'https']) {
        repository.url = keikoUrl
        repository.allowInsecureProtocol = true
        // Replaces, without reading it, a login the build asks for by name and this run lacks.
        def login = settingsObjects.newInstance(
            org.gradle.internal.credentials.DefaultPasswordCredentials)
        login.username = ${groovyString(RELAY_MAVEN_USERNAME)}
        login.password = ${groovyString(mirror.capability)}
        repository.setConfiguredCredentials(login)
    }
}
def keikoAll = { repositories ->
    repositories.configureEach(keikoUse)
    if (repositories.isEmpty()) repositories.maven { url = keikoUrl }
}
settingsEvaluated { settings ->
    keikoAll(settings.pluginManagement.repositories)
    keikoAll(settings.dependencyResolutionManagement.repositories)
}
beforeSettings { settings -> settings.pluginManagement.repositories.configureEach(keikoUse) }
gradle.beforeProject { project ->
    project.buildscript.repositories.configureEach(keikoUse)
    project.repositories.configureEach(keikoUse)
}
`;
}

/**
 * The Maven wrapper downloads its Maven from `MVNW_REPOURL`. The login rides in the URL, which curl
 * and wget send. The Windows script reads it from the two variables instead.
 */
export function mavenWrapperRelayEnvironment(
  origin: string,
  maven: readonly BoundMavenRepository[],
  platform: NodeJS.Platform,
): Record<string, string> {
  // As Maven does: a mirror that names Central wins over an earlier one that matches by pattern.
  const mirror =
    maven.find((entry) => entry.mirrorOf?.trim() === "central") ?? maven.find(mirrorsCentral);
  if (mirror === undefined) return {};
  const url = new URL(repositoryRelayBaseUrl(origin, mirror.relayId).replace(/\/$/u, ""));
  if (platform === "win32")
    return {
      MVNW_REPOURL: url.href,
      MVNW_USERNAME: RELAY_MAVEN_USERNAME,
      MVNW_PASSWORD: mirror.capability,
    };
  url.username = RELAY_MAVEN_USERNAME;
  url.password = mirror.capability;
  return { MVNW_REPOURL: url.href };
}
