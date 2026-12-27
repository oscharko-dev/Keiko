// Flat ESLint config. typescript-eslint strict + type-checked. Zero-warning policy enforced via --max-warnings=0.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

import { testDeterminismPlugin } from "./scripts/lib/eslint-test-determinism.mjs";

const sonarCompatibilityPlugin = {
  rules: {
    "no-fractional-numeric-separators": {
      meta: {
        messages: {
          forbidden:
            "Use scientific notation instead of separators in a fractional numeric literal.",
        },
        type: "problem",
      },
      create(context) {
        return {
          Literal(node) {
            if (typeof node.value !== "number") return;
            const source = context.sourceCode.getText(node);
            // KEIKO-0381: the separator must be IN the fractional part. Testing the
            // whole literal for "." and "_" independently also condemns `1_000_000.5`, where the
            // underscores only group the integer part — a legitimate literal the message
            // ("...in a fractional numeric literal") does not even describe.
            const fractionStart = source.indexOf(".");
            if (fractionStart === -1) return;
            // The exponent is not the fractional part either: `1.0e1_0` groups digits in the
            // EXPONENT and its fraction is a bare `0`. Flagging it repeated the original mistake
            // one field over — the message would name a fractional separator that is not there
            // (review finding on #3159). Cut at the exponent marker before testing.
            const fraction = source.slice(fractionStart + 1).split(/[eE]/u)[0];
            if (!fraction.includes("_")) return;
            context.report({ messageId: "forbidden", node });
          },
        };
      },
    },
    "require-sort-comparator": {
      meta: {
        messages: { required: "sort() and toSorted() require an explicit comparator." },
        type: "problem",
      },
      create(context) {
        return {
          CallExpression(node) {
            const property = node.callee.type === "MemberExpression" ? node.callee.property : null;
            const method = property?.type === "Identifier" ? property.name : undefined;
            if ((method === "sort" || method === "toSorted") && node.arguments.length === 0) {
              context.report({ messageId: "required", node });
            }
          },
        };
      },
    },
  },
};

export default defineConfig(
  {
    ignores: [
      ".stryker-tmp/**",
      ".stryker-debug-launch-tmp/**",
      "reports/mutation/**",
      "dist/**",
      "**/dist/**",
      "coverage/**",
      // Playwright output (.gitignore line "test-results/"): trace-viewer resource bundles under
      // test-results/.playwright-artifacts-*/traces/resources/*.js are minified browser code with no
      // source maps. Left in the lint set, one local e2e run followed by `npm run lint` reported
      // thousands of no-undef / return-type / complexity findings that belong to no source file.
      "test-results/**",
      "node_modules/**",
      "packages/keiko-ui/**",
      "ui/**",
      ".claude/**",
      ".keiko/**",
      "sandbox/**",
      "only-for-internal-use/**",
      "Only for Internal Use/**",
      "tests/architecture/fixtures/**",
      // Standalone frontend test-generation fixture projects (Issue #1203): intentionally idiomatic
      // example code with uninstalled deps (React, Testing Library, Playwright), held as data — not
      // product code subject to the repo's strict typed rules. Excluded from build and test collection.
      "tests/fixtures/frontend-test-generation/**",
      // Baseline repository of the live Coding Workbench qualification lab (#3872): a standalone
      // project with its own strict ESLint bar, deliberately carrying the findings the lint-bar
      // task asks the agent to fix. It is data the lab edits inside a scratch copy, not product code.
      "tests/fixtures/coding-workbench-lab/ledger-lab/**",
      // The nested-monorepo baseline of the same lab (#4271, T37 to T41): a polyglot Maven and npm
      // workspace whose plain JavaScript the lab runs and edits in a scratch copy; data, not product.
      "tests/fixtures/coding-workbench-lab/polyglot-mono/**",
      // The acceptance-task projects (#4492): plain Node projects a Coding run repairs and tests in
      // a scratch copy, one with a deliberate defect; data the acceptance test copies, not product.
      "tests/fixtures/coding-acceptance/**",
      // Design-system evidence reproduction harnesses (e.g. the #1293 computed-value equivalence
      // harness): standalone Node + Playwright scripts that mix Node and in-browser (page.evaluate)
      // globals and live outside any TypeScript program. They are committed evidence/repro artifacts,
      // not product code, so they are excluded from the strict typed lint (like the fixtures above).
      "docs/design-system/evidence/**/*.mjs",
      // Real-subprocess LSP test fixture (Issue #1381): a standalone Node `.mjs` script spawned as an
      // external language-server child in integration tests. It lives outside any TypeScript program
      // (it is executed, not imported), so it is excluded from the strict typed lint like the
      // evidence harnesses above — not product code.
      "packages/keiko-server/src/editor/lsp/testing/*.mjs",
      // Hermetic DAP subprocess fixture (Issue #2343), executed as an external child rather than
      // imported into the TypeScript project. Keep the exclusion as narrow as the existing LSP one.
      "packages/keiko-server/src/editor/dap/testing/*.mjs",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/explicit-function-return-type": "error",
      // The underscore prefix is this repository's "deliberately unused" marker, and it was only
      // honoured for arguments: every other position needed a `void x;` statement to stay quiet.
      // typescript-eslint 8.69.0 started reporting those as meaningless, which is correct — they
      // discard nothing. State the convention once here instead, in every position the codebase
      // uses it, and a rest-destructure that exists to omit a key needs no marker at all.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          argsIgnorePattern: "^_",
          caughtErrors: "all",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
          varsIgnorePattern: "^_",
        },
      ],
      complexity: ["error", 10],
      "max-lines-per-function": ["error", { max: 50, skipBlankLines: true, skipComments: true }],
      "no-console": "warn",
    },
  },
  {
    files: ["eslint.config.js"],
    rules: { "@typescript-eslint/explicit-function-return-type": "off" },
  },
  // The keiko-editor package's build tsconfig (tsconfig.json) excludes test files and the jsdom
  // setup so they never reach dist. Point the typed-lint parser at the package's lint-only project
  // (tsconfig.eslint.json) for those files so the React component suites and the setup are still
  // fully type-checked under strict-type-checked.
  {
    files: [
      "packages/keiko-editor/src/**/*.{ts,tsx}",
      "packages/keiko-editor/vitest.config.ts",
      "packages/keiko-editor/vitest.setup.ts",
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ["packages/keiko-editor/tsconfig.eslint.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // Test files are exempt from max-lines-per-function: describe() blocks legitimately group many
  // it() cases. Covers both TypeScript suites and the .mjs harnesses for the Node build/gate scripts
  // (e.g. scripts/__tests__/*.test.mjs, which test the .mjs supply-chain and package-surface gates).
  {
    files: ["**/*.test.ts", "**/*.test.tsx", "**/*.test.mjs", "**/*.spec.ts", "**/*.spec.tsx"],
    rules: { "max-lines-per-function": "off" },
  },
  // Quality-gate hardening plan 2026-11-21, P3: the three test patterns whose verdict depends on the
  // machine, the clock or chance. Existing occurrences are held in the shrink-only register
  // eslint-suppressions.json; prune it with `node scripts/lint-repository.mjs --prune-suppressions`.
  {
    files: ["**/*.test.ts", "**/*.test.tsx", "**/*.test.mjs", "**/*.spec.ts", "**/*.spec.tsx"],
    plugins: { "keiko-test-determinism": testDeterminismPlugin },
    rules: {
      "keiko-test-determinism/no-unguarded-wall-clock-assertion": "error",
      "keiko-test-determinism/no-fixed-sleep": "error",
      "keiko-test-determinism/no-short-hex-negative-substring": "error",
    },
  },
  // KEIKO-0761 shipped the exemption above, which makes any `// eslint-disable-next-line
  // max-lines-per-function` comment inside a spec file dead — ESLint reports each as unused
  // and the --max-warnings=0 lint fails. Removing those comments from
  // `tests/e2e/editor-performance.spec.ts` is prohibited: the file is a member of
  // `D12_MEASUREMENT_TOOLCHAIN_PATHS` (scripts/d12-measurement-toolchain.mjs), and any byte
  // change requires a full Linux reference-environment re-measurement (ADR-0156 D6).
  // Silencing the `unused-disable` report here keeps both invariants intact.
  {
    files: ["tests/e2e/editor-performance.spec.ts", "tests/e2e/editor-debugging-2348.spec.ts"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },
  { files: ["**/*.{js,cjs}"], ...tseslint.configs.disableTypeChecked },
  // The design-system pages are legacy static-HTML measurement fixtures whose JS runs feature
  // detection under try/catch to survive being loaded in a browser that lacks the API. An empty
  // catch there is a deliberate probe-and-continue, not a swallowed error — the alternative would
  // wrap every measurement in an availability preamble. Product runtime code is out of scope of
  // this override and remains subject to the repository-wide "no silent failures" rule.
  {
    files: ["design-system/**/*.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        getComputedStyle: "readonly",
        localStorage: "readonly",
        location: "readonly",
        window: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/explicit-function-return-type": "off",
      "max-lines-per-function": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: {
      globals: {
        module: "readonly",
        require: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
      },
    },
  },
  // Build and GitHub Action tooling is Node ESM outside the TypeScript program: disable type-aware
  // rules and permit console output (these scripts report gate progress on stdout).
  {
    files: ["scripts/**/*.mjs", ".github/actions/**/main.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ["scripts/**/*.mjs", ".github/actions/**/main.mjs"],
    languageOptions: {
      // structuredClone is a Node built-in since 17 and the repository floor is 24; declare it the
      // same way this config declares every other runtime global it relies on.
      globals: { console: "readonly", process: "readonly", structuredClone: "readonly" },
    },
    rules: {
      "no-console": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  // Native protocol harnesses are executable Node ESM outside the TypeScript program.
  { files: ["native/**/*.mjs"], ...tseslint.configs.disableTypeChecked },
  {
    files: ["native/**/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        URL: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        process: "readonly",
        setTimeout: "readonly",
      },
    },
    rules: {
      "no-console": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  {
    files: [
      "scripts/check-lcov-source-mapping.mjs",
      "scripts/check-mutation-quality.mjs",
      "scripts/check-mutation-scope.mjs",
      "scripts/check-sonar-pr-quality-gate.mjs",
    ],
    plugins: { "keiko-sonar": sonarCompatibilityPlugin },
    rules: {
      "keiko-sonar/no-fractional-numeric-separators": "error",
      "keiko-sonar/require-sort-comparator": "error",
      "no-restricted-syntax": [
        "error",
        {
          message: "Use non-mutating toSorted() with an explicit comparator.",
          selector: "CallExpression[callee.property.name='sort']",
        },
      ],
    },
  },
  // A passage's stable id carries its chat and the moment the folder was connected. Ordering by it
  // gave the same question other passages in every chat; compareEvidencePosition is the one order.
  {
    files: ["packages/*/src/**/*.ts"],
    ignores: ["packages/keiko-contracts/src/comparators.ts", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          "CallExpression[callee.property.name='localeCompare'][callee.object.property.name='stableId']",
          "CallExpression[callee.name='compareStrings'] > MemberExpression[property.name='stableId']",
          "BinaryExpression[operator=/^[<>]=?$/][left.property.name='stableId']",
          "Property[key.name='tieKey'] > MemberExpression[property.name='stableId']",
        ].map((selector) => ({
          message:
            "Order equal passages with compareEvidencePosition(); a stable id differs per chat.",
          selector,
        })),
      ],
    },
  },
  {
    files: ["tests/e2e/fixtures/*.js"],
    languageOptions: { globals: { Buffer: "readonly", process: "readonly" } },
    rules: { "@typescript-eslint/explicit-function-return-type": "off" },
  },
  // Standalone Node ESM helpers spawned directly by Playwright webServer (e.g. the deterministic
  // model mock) live outside the TypeScript program: disable type-aware rules and permit console.
  { files: ["tests/e2e/support/**/*.mjs"], ...tseslint.configs.disableTypeChecked },
  {
    files: ["tests/e2e/support/**/*.mjs"],
    languageOptions: {
      globals: { console: "readonly", process: "readonly", URL: "readonly", Buffer: "readonly" },
    },
    rules: {
      "no-console": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  prettier,
);
