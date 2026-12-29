import { join } from "node:path";

// Keep the fixture independent of the native profile. A missing denial must fail its proof.
export function accountReadLocations(home: string, id: string): Readonly<Record<string, string>> {
  const marker = `keiko-canary-${id}`;
  return {
    ssh: join(home, ".ssh", marker),
    aws: join(home, ".aws", marker),
    azure: join(home, ".azure", marker),
    kubernetes: join(home, ".kube", marker),
    gcloud: join(home, ".config", "gcloud", marker),
    git: join(home, ".git-credentials"),
  };
}
