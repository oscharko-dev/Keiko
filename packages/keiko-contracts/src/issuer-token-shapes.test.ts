import { describe, expect, it } from "vitest";
import { containsIssuerToken, replaceIssuerTokens } from "./issuer-token-shapes.js";

// Synthetic bodies, joined at runtime so no contiguous credential shape is stored in this file.
const BODY = "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm3Nn4Oo5Pp6Qq7Rr8Ss9Tt0";
const TOKENS: readonly (readonly [string, string])[] = [
  ["GitHub fine-grained", ["github", "pat", BODY.slice(0, 22), BODY.slice(0, 59)].join("_")],
  ["npm", ["npm", BODY.slice(0, 36)].join("_")],
  ["GitLab", ["glpat", BODY.slice(0, 20)].join("-")],
  ["GitLab with - and _", ["glpat", "Aa1_Bb2-Cc3Dd4Ee5Ff6"].join("-")],
  ["GitLab routable", ["glpat", `${BODY.slice(0, 27)}.0w1a2b3c4`].join("-")],
  ["GitLab routable with version", ["glpat", `${BODY.slice(0, 27)}.01.0w1a2b3c4`].join("-")],
];

const LETTERS = "aBcDEfgHiJkLmNOpqRsTuVwXyZabcdefghij";
const HEX = "0a1b2c3d4e5f60718293a4b5c6d7e8f9".repeat(2);
const BASE32 = "A2B3C4D5E6F7G2H3I4J5K6L7M2N3O4P5".repeat(2);
const LONG = BODY.repeat(4);
const SMALL = "abcdefghijklmnopqrstuvwxyz".repeat(2);
const jwt = (start: string): string =>
  [`${start}${LONG.slice(0, 40)}`, `eyJ${LONG.slice(0, 200)}`, LONG.slice(0, 86)].join(".");
// Each row: the name, the prefix in pieces, the rest of the token.
const FURTHER_TOKENS: readonly (readonly [string, readonly string[], string])[] = [
  ["GitHub classic", ["gh", "p_"], BODY.slice(0, 36)],
  ["GitHub App, stateless", ["gh", "s_1234567_"], jwt(`eyJ`)],
  ["AWS access key id", ["AK", "IA"], BASE32.slice(0, 16)],
  ["AWS temporary key id", ["AS", "IA"], BASE32.slice(0, 16)],
  ["GitLab deploy", ["gldt", "-"], BODY.slice(0, 20)],
  ["GitLab CI job", ["glcbt", "-64_"], BODY.slice(0, 20)],
  ["GitLab CI job, JSON Web Token", ["glc", "bt-"], jwt(`eyJ`)],
  ["GitLab runner", ["gl", "rt-t1_"], BODY.slice(0, 20)],
  ["GitLab trigger", ["glptt", "-"], HEX.slice(0, 40)],
  ["GitLab agent", ["glagent", "-"], BODY.slice(0, 50)],
  ["Slack bot", ["xox", "b-"], `1234567890-1234567890-${BODY.slice(0, 24)}`],
  ["Slack rotating", ["xoxe", ".xox", "p-"], `1-${LONG.slice(0, 120)}`],
  ["Slack app", ["xapp", "-1-"], `${BASE32.slice(0, 11)}-1234567890-${HEX}`],
  ["Slack workflow", ["xwfp", "-"], `1234567890-1234567890-${BODY.slice(0, 24)}`],
  ["Google API key", ["AI", "za"], BODY.slice(0, 35)],
  ["Google client secret", ["GOC", "SPX-"], BODY.slice(0, 28)],
  ["Google access", ["ya", "29."], LONG.slice(0, 120)],
  ["Google service account", ["ya", "29.c."], LONG.slice(0, 120)],
  ["Google federation", ["ya", "29.d."], LONG.slice(0, 120)],
  ["Stripe key", ["sk", "_live_"], BODY.slice(0, 24)],
  ["Stripe webhook", ["wh", "sec_"], BODY.slice(0, 32)],
  ["Hugging Face", ["h", "f_"], LETTERS.slice(0, 34)],
  ["Hugging Face organization", ["api", "_org_"], LETTERS.slice(0, 34)],
  ["Groq", ["gs", "k_"], BODY.slice(0, 52)],
  ["xAI", ["xa", "i-"], LONG.slice(0, 80)],
  ["Perplexity", ["pp", "lx-"], BODY.slice(0, 48)],
  ["Replicate", ["r", "8_"], BODY.slice(0, 37)],
  ["NVIDIA", ["nv", "api-"], LONG.slice(0, 64)],
  ["PyPI", ["py", "pi-AgE"], LONG.slice(0, 150)],
  ["Docker", ["dckr", "_pat_"], BODY.slice(0, 27)],
  ["Vault", ["hv", "s."], LONG.slice(0, 95)],
  ["Atlassian API", ["ATA", "TT3"], `${LONG.slice(0, 180)}=${HEX.slice(0, 8)}`],
  ["Bitbucket app password", ["AT", "BB"], BODY.slice(0, 32)],
  ["Bitbucket Data Center", ["BB", "DC-"], BODY.slice(0, 44)],
  ["SonarQube", ["sq", "u_"], HEX.slice(0, 40)],
  ["Artifactory key", ["AK", "Cp8"], LONG.slice(0, 69)],
  ["Artifactory reference", ["cmVm", "dGtu"], BODY.slice(0, 56)],
  ["Databricks", ["da", "pi"], HEX.slice(0, 32)],
  ["DigitalOcean", ["dop", "_v1_"], HEX],
  ["SendGrid", ["S", "G."], `${BODY.slice(0, 22)}.${BODY.slice(0, 43)}`],
  ["Shopify", ["shp", "at_"], HEX.slice(0, 32)],
  ["Grafana service account", ["gl", "sa_"], `${BODY.slice(0, 32)}_${HEX.slice(0, 8)}`],
  ["Grafana Cloud", ["gl", "c_"], BODY.slice(0, 60)],
  ["Linear", ["lin", "_api_"], BODY.slice(0, 40)],
  ["Notion", ["nt", "n_"], `12345678901${BODY.slice(0, 35)}`],
  ["Figma", ["fi", "gd_"], BODY.slice(0, 40)],
  ["Postman", ["PM", "AK-"], `${HEX.slice(0, 24)}-${HEX.slice(0, 34)}`],
  ["Doppler", ["dp", ".st.dev."], BODY.slice(0, 43)],
  ["Dynatrace", ["dt0", "c01."], `${BASE32.slice(0, 24)}.${BASE32}`],
  ["New Relic", ["NR", "AK-"], BASE32.slice(0, 27)],
  ["Terraform Cloud", [BODY.slice(0, 14), ".atlas", "v1."], LONG.slice(0, 67)],
  ["Azure client secret", ["Ab1", "8", "Q~"], BODY.slice(0, 34)],
  ["Azure DevOps", [LONG.slice(0, 76), "AZ", "DO"], BODY.slice(0, 4)],
  ["age", ["AGE-SECRET", "-KEY-1"], BASE32.slice(0, 58)],
  ["AWS temporary key id without a digit", ["AS", "IA"], "QWERTZUIOPASDFGH"],
  ["Google API key, longer", ["AI", "za"], BODY.slice(0, 40)],
  ["Google AI Studio", ["A", "Q."], `Ab8${BODY.slice(0, 48)}`],
  ["Databricks with version", ["da", "pi"], `${HEX.slice(0, 32)}-2`],
  ["Azure storage", [LONG.slice(0, 76), "+A", "St"], `${BODY.slice(0, 6)}==`],
  ["Slack session", ["xox", "d-"], `AbC%2F${LONG.slice(0, 80)}`],
  [
    "Slack webhook",
    ["hooks.slack", ".com/serv", "ices/"],
    `T0A1B2C3D/B0A1B2C3D/${BODY.slice(0, 24)}`,
  ],
  ["LangSmith", ["ls", "v2_pt_"], `${HEX.slice(0, 32)}_${HEX.slice(0, 10)}`],
  ["Stripe organization", ["sk", "_org_live_"], BODY.slice(0, 40)],
  ["1Password", ["op", "s_ey", "J"], LONG.slice(0, 200)],
  ["Sentry", ["sn", "tryu_"], HEX],
  ["Pulumi", ["pu", "l-"], HEX.slice(0, 40)],
  ["RubyGems", ["ruby", "gems_"], HEX.slice(0, 48)],
  ["NuGet", ["oy", "2"], `${HEX.slice(0, 40)}xyz`],
  ["Heroku", ["HR", "KU-"], `AA${LONG.slice(0, 58)}`],
  // One row per further prefix and per form that only its own alternative finds.
  ...["o", "u", "s", "r"].map(
    (kind) => [`GitHub gh${kind}`, ["gh", `${kind}_`], BODY.slice(0, 36)] as const,
  ),
  ["GitHub classic of small letters", ["gh", "p_"], SMALL.slice(0, 36)],
  [
    "GitHub fine-grained of small letters",
    ["github", "_pat_"],
    `${SMALL.slice(0, 22)}_${SMALL}${SMALL.slice(0, 7)}`,
  ],
  ["npm of small letters", ["np", "m_"], SMALL.slice(0, 36)],
  ...["BI", "CC"].map((kind) => [`AWS A${kind}A`, ["A", `${kind}A`], BASE32.slice(0, 16)] as const),
  ...["rtr", "jsrt", "ft", "imt", "wt", "oas", "soat", "ffct", "hcat"].map(
    (kind) => [`GitLab gl${kind}`, ["gl", `${kind}-`], BODY.slice(0, 20)] as const,
  ),
  ["GitLab deploy, routable", ["gl", "dt-"], `${BODY.slice(0, 27)}.01.0w1a2b3c4`],
  ["GitLab CI job, JSON Web Token with a cell", ["glc", "bt-64_"], jwt(`eyJ`)],
  ...["b", "r", "s"].map(
    (kind) => [`Vault hv${kind} of small letters`, ["h", `v${kind}.`], HEX.repeat(2)] as const,
  ),
  ["Databricks OAuth secret", ["do", "se"], HEX.slice(0, 32)],
  ["Azure storage, newer", [LONG.slice(0, 76), "AC", "Db"], `${BODY.slice(0, 6)}==`],
  ...["rk_live", "sk_test", "rk_test"].map(
    (kind) =>
      [`Stripe ${kind}`, [kind.slice(0, 2), `${kind.slice(2)}_`], BODY.slice(0, 24)] as const,
  ),
  ...["pt", "ct", "sa", "scim", "audit"].map(
    (kind) => [`Doppler ${kind}`, ["dp", `.${kind}.`], BODY.slice(0, 43)] as const,
  ),
  ...["o", "r", "s"].map((kind) => [`DigitalOcean do${kind}`, ["do", `${kind}_v1_`], HEX] as const),
  ["Atlassian access", ["ATC", "TT3"], `${LONG.slice(0, 180)}=${HEX.slice(0, 8)}`],
  ...["a", "b", "p"].map(
    (kind) => [`SonarQube sq${kind}`, ["sq", `${kind}_`], HEX.slice(0, 40)] as const,
  ),
  ["Docker organization", ["dckr", "_oat_"], BODY.slice(0, 27)],
  ...["ca", "pa", "ss", "ua"].map(
    (kind) => [`Shopify shp${kind}`, ["shp", `${kind}_`], HEX.slice(0, 32)] as const,
  ),
  ["Sentry organization", ["sntr", "ys_ey", "J"], LONG.slice(0, 200)],
  ["Slack refresh", ["xox", "r-"], `1-1234567890-${SMALL.slice(0, 24)}`],
  ...["workflows", "triggers"].map(
    (kind) =>
      [
        `Slack ${kind}`,
        ["hooks.slack", `.com/${kind}/`],
        `T0A1B2C3D/B0A1B2C3D/${BODY.slice(0, 24)}/${BODY.slice(0, 24)}`,
      ] as const,
  ),
];

describe("issuer-prefixed access tokens", () => {
  it.each(FURTHER_TOKENS)("removes a whole %s token and nothing around it", (_name, start, end) => {
    const token = `${start.join("")}${end}`;
    expect(containsIssuerToken(token)).toBe(true);
    expect(replaceIssuerTokens(`use ${token}, then stop.`, "[X]")).toBe("use [X], then stop.");
    for (const before of ["\\n", "key_", "token=", "https://u:", '"'])
      expect(replaceIssuerTokens(`${before}${token}"`, "[X]")).toBe(`${before}[X]"`);
  });

  it.each(FURTHER_TOKENS)("finds a %s token after an escape", (_name, start, end) => {
    const token = `${start.join("")}${end}`;
    for (const before of [
      "%3D",
      "%20",
      "%253D",
      "\\t",
      "\\f",
      "\\u003d",
      "\\x0a",
      "\u001b[32m",
      "\\u001b[0;32m",
    ])
      expect(replaceIssuerTokens(`${before}${token}"`, "[X]")).toBe(`${before}[X]"`);
  });

  it.each([
    ["GitHub classic", ["gh", "p_"]],
    ["Vault", ["hv", "s."]],
    ["GitLab runner", ["gl", "rt-"]],
  ] as const)("still finds a %s token that was cut", (_name, start) => {
    expect(replaceIssuerTokens(`${start.join("")}${BODY.slice(0, 24)}…`, "[X]")).toBe("[X]…");
  });

  // Quadratic matching needs many times the test's time limit here; linear matching a moment.
  it.each(["gldt-", "glrt-1-", "glpat-A1", "ghs_1_eyJ", "xoxe.xoxb-1", "abc1Q~", "a."])(
    "reads a long run of %s in linear time",
    (piece) => {
      const run = piece.repeat(Math.ceil(400_000 / piece.length));
      expect(containsIssuerToken(`${run} `)).toBe(containsIssuerToken(piece.repeat(40)));
      expect(replaceIssuerTokens(run, "").length).toBeLessThanOrEqual(run.length);
    },
  );

  it.each([
    // Same letters as a prefix, but an ordinary name, a short value or a documentation placeholder.
    "hf_getModelConfigurationFromCache",
    "hf_transfer hf_hub_download HF_TOKEN=hf_xxx",
    "api_org_members_by_department",
    "ASIAPACIFICREGIONALOFFICE",
    "ASIAPACIFICREGION",
    "AKIA and ASIA start AWS access key ids",
    // Joined at runtime: the secret scan reads a GitLab prefix and 20 characters as a token.
    ["gldt", " glrt- glcbt- are GitLab prefixes"].join("-"),
    "glagent-k8s-cluster-production-01",
    "xapp-configuration-reference",
    ["xoxb", "your-token-goes-in-here"].join("-"),
    "const nvapiVersion = 'nvapi-r535-developer';",
    "gsk_portfolio_overview_quarter_three",
    "xai-explainable-ai-for-credit-decisions-in-regulated-banks",
    "dapicommunicationlayerconfiguration",
    "SG.example.com",
    "dp.offsetParent.getBoundingClientRect",
    "ya29.example",
    "org.atlasv1.example",
    "squ_table_name_with_many_columns_in_it",
    "sha512-hf0a1b2c3d4e5f60718293a4b5c6d7e8f9==",
    "ghs_installation_token",
    // Inside an encoded blob, as a WebAssembly module in base64 has it.
    "AEUNlAEMkwELABIAIQLCAALQAERQ2VAQyUAQsgASACECwg",
    "ghp_REPLACE_ME",
    "com.hvb.CustomerAccountServiceImplementation",
    "de.hvs.PortalAuthenticationConfiguration",
    ["glrt", "2024-quarterly-results-summary"].join("-"),
    ["glrt", "detector-v2-simulation-results"].join("-"),
    ["glft", "base-german-v2-finetuned-model"].join("-"),
    ["gldt", "2025-roadmap-for-the-platform"].join("-"),
    "xapp-1-configuration-reference-guide",
    ["xoxo", "2024-valentines-day-campaign"].join("-"),
    "disk_test_PerformanceBenchmarkRunner",
    "benchmark_test_ConcurrentConnectionPool",
    // Joined at runtime: a word that ends in `sk`, before an ordinary id.
    ["task", "live", HEX.slice(0, 32)].join("_"),
    "import com.hvb.Sepa2CreditTransferServiceImpl;",
    "import de.hvb.Iso20022PaymentInitiationService;",
    // Inside an encoded font and an encoded picture.
    `CQAA${["AK", "IA"].join("")}AAADAAEECQABABIAgAAF`,
    `x9Q${["AI", "za"].join("")}${BODY.slice(0, 60)}`,
    ["gldt", "deployTokenRotationRunbook.md"].join("-"),
    ["glrt", "myDetectorClassForSimulation"].join("-"),
    ["glcbt", "ciJobTokenScopeMigration"].join("-"),
    ["docs/glptt", "pipelineTriggerTokens.md"].join("-"),
    ["glft", "BertBaseGermanCased-v2"].join("-"),
    ["xoxo", "valentinesDayCampaign-landing"].join("-"),
    ["xoxo", "20240214-campaign-banner.png"].join("-"),
    ["mcp__gitlab__glrt", "registerRunnerAuthentication"].join("-"),
    "hf_loadLlama2ModelFromPretrained",
    "hf_Qwen2ForCausalLanguageModel",
    // Tools of a server that is named like a prefix.
    "mcp_hf_SearchIncidentDeploymentDeployment_7213cc525016",
    "mcp_hf_createdeploymentdashboardpipeline17_fe0b21bd1625",
    "mcp_api_org_executedashboarddeploymentcomments_e24d71919a2e",
    "ghs_installationtokenexpired",
    // Each of these is refused by one guard alone.
    "configd_get_network_configuration_for_all_active_interfaces",
    "import de.hvs.Iso20022PaymentInitiationService;",
    "hvs.lookup-2024-table-for-tenants",
    "hvs.PortalAuthenticationConfiguration",
    `hf_${BASE32.slice(0, 34)}`,
    "ghs_installationtoken2024cache",
    "ghs_installationTokenRefreshService",
    ["gldt", "RELEASE-NOTES-2024-ARCHIVE"].join("-"),
    ["gldt", "deploytokenrotationrunbook"].join("-"),
    ["glagent", "kubernetes-cluster-production-europe-west-configuration-map"].join("-"),
    `${LONG.slice(0, 76)}${["AZ", "DO"].join("")}${BODY.slice(0, 5)}`,
    `${["oy", "2"].join("")}${HEX.slice(0, 44)}`,
  ])("leaves the ordinary text as it is: %s", (text) => {
    expect(replaceIssuerTokens(text, "[X]")).toBe(text);
    expect(containsIssuerToken(text)).toBe(false);
  });

  it.each(TOKENS)("removes a whole %s token and nothing around it", (_name, token) => {
    expect(containsIssuerToken(token)).toBe(true);
    expect(replaceIssuerTokens(`use ${token}, then stop.`, "[X]")).toBe("use [X], then stop.");
    expect(replaceIssuerTokens(`${token} ${token}`, "[X]")).toBe("[X] [X]");
  });

  it.each(TOKENS)("finds a %s token glued to the text before it", (_name, token) => {
    for (const before of [
      "\\n",
      "key_",
      "//registry.example.test/:_authToken=",
      "https://u:",
      '"',
    ]) {
      expect(replaceIssuerTokens(`${before}${token}`, "[X]")).toBe(`${before}[X]`);
    }
  });

  it.each(TOKENS)("finds a %s token cut after 20 characters of its body", (_name, token) => {
    const prefix = /^(?:github_pat_|npm_|glpat-)/u.exec(token)?.[0] ?? "";
    const cut = token.slice(0, prefix.length + 20);
    expect(replaceIssuerTokens(`${cut}…`, "[X]")).toBe("[X]…");
    expect(containsIssuerToken(cut.slice(0, -1))).toBe(false);
  });

  it("leaves the ordinary text after a classic GitLab token as it is", () => {
    const token = ["glpat", BODY.slice(0, 20)].join("-");
    for (const after of [".localhost:8080", ".backup001", ".example.com", ". Next sentence"]) {
      expect(replaceIssuerTokens(`${token}${after}`, "[X]")).toBe(`[X]${after}`);
    }
  });

  it.each(["glpat", "gldt"])("reads a longer word after a %s token as text", (prefix) => {
    const token = [prefix, BODY.slice(0, 27)].join("-");
    expect(replaceIssuerTokens(`${token}.environment`, "[X]")).toBe("[X].environment");
  });

  it("answers the same on every call", () => {
    const token = TOKENS[0]?.[1] ?? "";
    expect([1, 2, 3].map(() => containsIssuerToken(token))).toEqual([true, true, true]);
  });

  it("inserts the replacement literally", () => {
    expect(replaceIssuerTokens(TOKENS[1]?.[1] ?? "", "$&$1")).toBe("$&$1");
  });

  it.each([
    "npm_config_registry",
    "npm_config_user_agent",
    "npm_package_engines_node",
    "npm_lifecycle_event",
    "npm_",
    "npm_getPackageVulnerabilities",
    "mcp_npm_getpackagevulnerabilitie_dd3d173070ab",
    "github_pat_",
    "mcp_github_pat_getpullrequestcomments_b574e0972c1d",
    "github_pat_rotation_for_service_accounts",
    "const github_pat_expires_at = readExpiry();",
    "GITHUB_PAT_FOR_RELEASE_PUBLISHING",
    "glpat-",
    "glpat-rotation-guide",
    // Joined at runtime: the secret scan reads `glpat-` and 20 characters as a token.
    ["glpat", "token-rotation-runbook"].join("-"),
    ["glpat", "renovate_bot-credentials"].join("-"),
    `glpat-${"x".repeat(20)}`,
    "GitLab personal access tokens start with glpat- and npm tokens with npm_.",
    "npm run build && npm install --ignore-scripts",
    "sha512-Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm3Nn4Oo5Pp6Qq7Rr8Ss9Tt0==",
  ])("leaves an ordinary look-alike as it is: %s", (text) => {
    expect(containsIssuerToken(text)).toBe(false);
    expect(replaceIssuerTokens(text, "[X]")).toBe(text);
  });
});
