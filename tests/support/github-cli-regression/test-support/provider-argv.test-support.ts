// The fixed GitHub REST GET envelope retained by the #3384 F32 command regressions.
export function buildGitHubApiGetArgv(endpoint: string, projection: string): readonly string[] {
  return ["api", "--hostname", "github.com", "--method", "GET", endpoint, "--jq", projection];
}
