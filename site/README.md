# Keiko product site

Open [index.html](index.html) directly for a working preview. The page consumes the design system’s primitive, semantic and surface tokens, local type, Lift icons, logo, buttons, pills and composer. The page stylesheet owns editorial layout and the scaled-down product scenes.

## Static deployment

From the repository root with Node.js 26, choose a new output directory.

```sh
node site/export.js /path/to/keiko-public
```

Upload **only the contents of that directory** to an HTTPS static host. Serve index.html as the directory default. Keep the relative design-system directory, including the font licence. Paths work under a subdirectory. Enable compression, serve JS, SVG and WOFF2 with their correct MIME types and revalidate the unversioned assets on deployment. The export refuses an existing directory. Publish it atomically, retaining the previous output for rollback. No application server, analytics, package installation, external assets or runtime configuration are required. This change does not enable hosting.

## Publish a post or video lesson

The blog is maintained in Git. Its index is [blog.html](blog.html). The [publication list](publication.json) names the posts and local media that ship. Drafts and templates stay outside the export. Every article works as a standalone URL.

1. Copy [check-a-citation.html](check-a-citation.html) to a lowercase, hyphenated name in this directory. Update the title, description, heading, content and next link. Use plain text for every instruction. Keep decorative artwork separate from the text. Check the workflow on a clean practice project before publishing.
2. Copy one article link in the blog index. Set the destination, topic, title and summary. For a lesson, label the link “Watch tutorial” and include its actual duration. Add the file name without `.html` to `posts` in the publication list.
3. For a recording, replace the article illustration with the [native video fragment](templates/video.html). Put the matching video, poster and timed English captions under `site/media/`. Change every example reference, title, dimension and the full transcript. Describe essential visual changes in the narration or provide a described version. Use practice data, remove private metadata and check the recording for sensitive details. Publish only media cleared for redistribution.
4. List each media file by name in `media`. For example, the fragment uses `["citation.mp4", "citation.webp", "citation-en.vtt"]`. Lowercase names may include digits and hyphens. The export accepts MP4, WebM, WebVTT, WebP and AVIF. Keep a broadly supported MP4 source when offering WebM. Optimise the poster from the original capture. Preserve readable UI at 2× and avoid upscaling. The player never autoplays. Reserve its aspect ratio and use native controls.
5. Preview the export over HTTP under the intended base path. Check keyboard playback, seeking, captions, transcript, file download and the return to Blog at 320 CSS pixels and in both themes. Serve captions as `text/vtt`, use the corresponding video and image MIME types, and enable byte ranges for seeking.

## Images and scroll

The home page, blog covers and documentation use the Keiko SVG logo, Lift glyphs, vector line work and live text. The export excludes the avatar masters and design reference screenshots. Preserve intrinsic dimensions and avoid embedding a bitmap of the product. The connecting line, selection and task move with native view timelines. No scroll listener intercepts input. Browsers without view timelines and readers who disable motion see the complete connection in normal document flow.

## Motion and access

Each scene uses HTML and SVG with one 17-second loop of transform and opacity effects. Timings in seconds live with the elements in index.html. The first pair in data-stream sets the writing interval. A draft or shell command appears by character and a response by word. Use data-show and data-until for a panel or a temporary message and data-point for a pointer destination. Keep the reading pause at the end. Reserve layout space for each final frame.

Only the caption and nearby explanation are announced. Animated replicas are outside the tab order. Each scene pauses outside the viewport, in a hidden tab, on hover and on focus. Pause keeps the scene stopped until Resume. The HTML is the final still when scripts are unavailable or the person requests reduced motion. Check transitions with the OS preference both before and during playback.

## Verification

Run the following targeted checks with the repository dependencies and Playwright Chromium installed.

```sh
node_modules/.bin/tsc -p site
node_modules/.bin/eslint --max-warnings=0 site/*.js eslint.config.js
node --test --test-concurrency=1 site/*.test.js
```

The test exports to a fresh directory, serves the result to Chromium under a nested path with requests restricted to that fixture, and exercises keyboard input, both themes, reflow, axe, playback and reduced motion. Run mobile Lighthouse against the exported directory on a loopback static server to check performance. Avoid publishing test evidence in the site itself.

## Story verification

A Keiko 1.6.0 UI and BFF run with controlled test data exercised a grounded answer, task start and one-time push approval. The release guide, approval count, filenames and repository are fictional examples. Check the underlying behaviour again whenever the product changes.

| Story             | Product evidence                                                                                                                                                                                                                                                                                                                                                                                     | Limit                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat and sources  | [Grounded ask](../tests/e2e/atlassian-connectors-2246.smoke.spec.ts) in the running UI, plus [PDF citation](../packages/keiko-ui/src/app/components/desktop/GroundedAnswer.test.tsx) and [preview session](../packages/keiko-ui/src/app/components/desktop/widgets/cards/pdf-citation-preview-session.test.ts) tests                                                                                 | The browser journey uses a connector response fixture. The sample PDF and its page number illustrate the separate local preview path.                                        |
| Coding            | [Workbench run](../tests/e2e/coding-workbench-1990.spec.ts) and [approval](../tests/e2e/coding-workbench-1992.spec.ts) in the running UI, plus [progress](../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchProgress.test.tsx) and [diff](../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindowedDiff.test.tsx) tests | The runtime uses fixture events. The plan, edit and test result illustrate a task. The approval journey uses a push as its bounded action.                                   |
| Knowledge Pods    | [Local Knowledge regression](../tests/e2e/local-knowledge-regression.spec.ts) journeys for Pod creation, document selection and indexing with a local test gateway                                                                                                                                                                                                                                   | Storage is local. Model input can leave the computer under the configured provider policy.                                                                                   |
| Corporate network | [npm installation](../docs/install-with-npm.md) and [administrator controls](../docs/trust/administrator-controls.md). Isolated npm installation and upgrade through a test HTTPS proxy, plus CLI command checks                                                                                                                                                                                     | The proxy forwarded npm registry traffic. No customer Nexus instance was involved. The example assumes an approved registry with the package and its dependencies available. |
| Enterprise        | [Activity Log](../docs/observability/operation-notes.md), [trust documentation](../docs/trust/README.md) and the approval journey above                                                                                                                                                                                                                                                              | An approval applies only to the requested action.                                                                                                                            |
