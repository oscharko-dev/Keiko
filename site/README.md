# Keiko product site

Start with the [website design guide](../design-system/WEBSITE.md). Preview the exported index.html so the browser receives JavaScript and all design assets. The page consumes the design system’s primitive, semantic and surface tokens, local type, Lift icons, logo, buttons, pills and composer. The page stylesheet owns editorial layout and the scaled-down product scenes.

## Reading and themes

Use the app’s system font for headings, explanations, inputs and article text. Keep code, terminal output and source chips in the bundled JetBrains Mono. Use the same light and dark surfaces as the product. The browser test compares these with the generated app tokens. The export excludes the app’s optional contrast palette and retains native forced colours. Test new text on the actual background, including tinted selections, with the shared contrast calculator. The publication requires a ratio of at least 7 to 1 for text and 3 to 1 for control boundaries and focus indicators.

## Static deployment

Use Node.js 26 and the repository dependencies from the repository root. The command prints a fresh temporary directory containing the public files.

```sh
node site/export.ts
```

The exporter strips types from the three local browser scripts using Node’s built-in TypeScript support. The command can print an experimental API warning. Open the exported index.html locally or serve the output from a local HTTP server.

Upload **only the contents of that directory** to an HTTPS static host. Serve index.html as the directory default. Keep the relative design-system directory, including the font licence. Paths work under a subdirectory. Enable compression, serve JS, SVG and WOFF2 with their correct MIME types and revalidate the unversioned assets on deployment. Copy the output to the host before temporary files are cleared. Publish it atomically, retaining the previous output for rollback. No application server, analytics, package installation, external assets or runtime configuration are required. This change does not enable hosting.

## Publish a post or video lesson

The blog is maintained in Git. Its index is [blog.html](blog.html). The [publication list](publication.json) names the posts and local media that ship. Drafts and templates stay outside the export. Every article works as a standalone URL.

1. Keep the three layout comments `site:head`, `site:mast` and `site:footer` in order. The exporter inserts the shared navigation and assets before publication. Copy [check-a-citation.html](check-a-citation.html) to a lowercase, hyphenated name in this directory. Update the title, description, heading, content and next link. Use plain text for every instruction. Keep decorative artwork separate from the text. Check the workflow on a clean practice project before publishing.
2. Copy the entire article element in the blog index, including its link and the .story-copy wrapper used for search. The first article is featured. Set the destination, topic, title and summary. For a lesson, label the link “Watch tutorial” and include its actual duration. Add the file name without `.html` to `posts` in the publication list.
3. For a recording, replace the article illustration with the [native video fragment](templates/video.html). Put the matching video, poster and timed English captions under `site/media/`. Change every example reference, title, dimension and the full transcript. Describe essential visual changes in the narration or provide a described version. Use practice data, remove private metadata and check the recording for sensitive details. Publish only media cleared for redistribution.
4. List each media file by name in `media`. For example, the fragment uses `["citation.mp4", "citation.webp", "citation-en.vtt"]`. Lowercase names may include digits and hyphens. The export accepts MP4, WebM, WebVTT, WebP and AVIF. Keep a broadly supported MP4 source when offering WebM. Optimise the poster from the original capture. Preserve readable UI at 2× and avoid upscaling. The player never autoplays. Reserve its aspect ratio and use native controls.
5. Preview the export over HTTP under the intended base path. Check keyboard playback, seeking, captions, transcript, file download and the return to Blog at 320 CSS pixels and in both themes. Serve captions as `text/vtt`, use the corresponding video and image MIME types, and enable byte ranges for seeking.

## Images and scroll

The home page, blog covers and documentation use the Keiko SVG logo, Lift glyphs, vector line work and live text. The export excludes the avatar masters and design reference screenshots. Preserve intrinsic dimensions and avoid embedding a bitmap of the product. The connecting line, selection and task move with native view timelines. No scroll listener intercepts input. Browsers without view timelines and readers who disable motion see the complete connection in normal document flow.

## Motion and access

Keep Docs, Blog and the theme switch in the header at narrow widths. The Product disclosure groups the four product sections. At 38rem and below the same GitHub link moves into that disclosure. Without scripts GitHub stays in the header and the native Product disclosure still works. Check keyboard focus while resizing the page, including when GitHub is focused.

Each scene uses HTML and SVG with one 17-second timeline for text, focus cues and movement. Timings in seconds live with the elements in index.html. The first pair in data-stream sets the writing interval. Drafts, commands and responses use word groups, with time weighted by their length. Use data-show and data-until for a panel or a temporary message and data-point for a pointer destination. Keep the reading pause at the end. Reserve layout space for each final frame.

Each of the three named stops in a scene has a data-time position in seconds and a data-description for the polite status announcement. Selecting a stop freezes every effect in the scene. The caption and nearby explanation stay available to screen readers without announcing every letter. Animated replicas are outside the tab order. Each scene pauses outside the viewport, in a hidden tab, on hover and on focus. Pause keeps the scene stopped until Resume. The HTML is the final still when scripts are unavailable or the person requests reduced motion. Check transitions with the OS preference both before and during playback.

## Verification

The root `npm run typecheck` checks this project with its own TypeScript settings. The root
`npm run lint` covers the site in the repository partition.

Run the following targeted checks with the repository dependencies and Playwright Chromium installed.

```sh
node_modules/.bin/tsc -p site
node_modules/.bin/eslint --max-warnings=0 site/*.ts
npm run test:site
node_modules/.bin/vitest run --maxWorkers=4 tests/design-system/website*.test.ts
```

The package coverage configuration measures site TypeScript in Vitest. Its website tests use the published page structures and exercise the exporter and browser logic, including unavailable storage and clipboard access. The [coverage guide](../docs/qa/coverage-truth-model.md#reading-a-public-site-result) explains how to check for a per-file floor.

CI runs the browser suite (`npm run test:site`, every `site/**/*.test.ts`) as part of the Chromium smoke lane, `npm run test:e2e:smoke`. The browser suite exports to a fresh directory, serves the result to Chromium under a nested path with requests restricted to that fixture, and exercises keyboard input, both themes, reflow, axe, playback and reduced motion. Run mobile Lighthouse against the exported directory on a loopback static server to check performance. Avoid publishing test evidence in the site itself.

## Visual review

Use the [review gallery](../design-system/evidence/site/README.md) to compare the exported pages in light and dark. To capture a new set, install Playwright Chromium and make the WebP encoder `cwebp` available. Run `KEIKO_SITE_WEBP="$(command -v cwebp)" KEIKO_SITE_PROOF=/path/to/new-review node --test site/capture.test.ts` with a fresh destination. The encoder stores the browser pixels losslessly. No recorder or review media ships with the website.

## Story verification

A Keiko 1.6.0 UI and BFF run with controlled test data exercised a grounded answer, task start and one-time push approval. The release guide, approval count, filenames and repository are fictional examples. Check the underlying behaviour again whenever the product changes.

| Story             | Product evidence                                                                                                                                                                                                                                                                                                                                                                                     | Limit                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat and sources  | [Grounded ask](../tests/e2e/atlassian-connectors-2246.smoke.spec.ts) in the running UI, plus [PDF citation](../packages/keiko-ui/src/app/components/desktop/GroundedAnswer.test.tsx) and [preview session](../packages/keiko-ui/src/app/components/desktop/widgets/cards/pdf-citation-preview-session.test.ts) tests                                                                                 | The browser journey uses a connector response fixture. The sample PDF and its page number illustrate the separate local preview path.                                        |
| Coding            | [Workbench run](../tests/e2e/coding-workbench-1990.spec.ts) and [approval](../tests/e2e/coding-workbench-1992.spec.ts) in the running UI, plus [progress](../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchProgress.test.tsx) and [diff](../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindowedDiff.test.tsx) tests | The runtime uses fixture events. The plan, edit and test result illustrate a task. The approval journey uses a push as its bounded action.                                   |
| Knowledge Pods    | [Local Knowledge regression](../tests/e2e/local-knowledge-regression.spec.ts) journeys for Pod creation and document selection with a local test gateway. The separate catalog refresh run reached indexing but was interrupted during a later Chat capture                                                                                                                                          | Storage is local. Model input can leave the computer under the configured provider policy.                                                                                   |
| Corporate network | [npm installation](../docs/install-with-npm.md) and [administrator controls](../docs/trust/administrator-controls.md). Isolated npm installation and upgrade from 1.5.18 to 1.5.19 through a test HTTPS proxy, plus CLI command checks                                                                                                                                                               | The proxy forwarded npm registry traffic. No customer Nexus instance was involved. The example assumes an approved registry with the package and its dependencies available. |
| Enterprise        | [Activity Log](../docs/observability/operation-notes.md), [trust documentation](../docs/trust/README.md) and the approval journey above                                                                                                                                                                                                                                                              | An approval applies only to the requested action.                                                                                                                            |
