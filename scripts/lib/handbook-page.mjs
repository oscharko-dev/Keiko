// Renders one language of the illustrated handbook (Issue #4711) as a static page. The page holds no
// script and no external address; every file it names lies beside it in the package.

// The handbook's own words. They address nobody, so the form of address comes from the guides alone.
const LABELS = {
  en: { title: "Keiko Handbook", contents: "Contents", edition: "For Keiko {version}" },
  de: { title: "Keiko-Handbuch", contents: "Inhalt", edition: "Für Keiko {version}" },
};

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(text) {
  return text.replaceAll(/[&<>"']/gu, (character) => ESCAPES[character]);
}

/** Where a figure lies in the package, seen from its package root. */
export function packagedFigurePath(figure) {
  return `images/${figure.path}`;
}

function figureHtml(chapter, step) {
  const { figure } = step;
  if (figure === undefined) return "";
  const alt = escapeHtml(`${chapter.title}: ${step.title}`);
  return `
          <img src="../${escapeHtml(packagedFigurePath(figure))}" alt="${alt}" width="${String(figure.width)}" height="${String(figure.height)}">`;
}

function stepHtml(chapter, step) {
  return `
        <li>
          <h3>${escapeHtml(step.title)}</h3>
          <p>${escapeHtml(step.body)}</p>${figureHtml(chapter, step)}
        </li>`;
}

function chapterHtml(chapter, index) {
  return `
    <section class="chapter" id="${escapeHtml(chapter.topic)}">
      <p class="number">${String(index + 1)}</p>
      <h2>${escapeHtml(chapter.title)}</h2>
      <p class="lead">${escapeHtml(chapter.lead)}</p>
      <ol class="steps">${chapter.steps.map((step) => stepHtml(chapter, step)).join("")}
      </ol>
      <p class="note"><strong>${escapeHtml(chapter.noteLabel)}</strong> ${escapeHtml(chapter.note)}</p>
    </section>`;
}

function contentsHtml(chapters) {
  return chapters
    .map(
      (chapter) => `
        <li><a href="#${escapeHtml(chapter.topic)}">${escapeHtml(chapter.title)}</a><span>${escapeHtml(chapter.summary)}</span></li>`,
    )
    .join("");
}

/** The cover and the first page both name the Keiko version the handbook was made for. */
export function handbookHtml({ locale, chapters }, version) {
  const labels = LABELS[locale];
  if (labels === undefined) throw new Error(`The handbook has no labels for ${locale}`);
  const title = escapeHtml(labels.title);
  const edition = escapeHtml(labels.edition.replace("{version}", version));
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} – ${edition}</title>
  <link rel="stylesheet" href="../assets/keiko-tokens.css">
  <link rel="stylesheet" href="../assets/handbook.css">
</head>
<body>
  <header class="cover">
    <img src="../assets/keiko-logo.svg" alt="" width="96" height="96">
    <h1>${title}</h1>
    <p>${edition}</p>
  </header>
  <main data-theme="light">
    <nav class="contents" aria-labelledby="contents">
      <p class="edition">${title} · ${edition}</p>
      <h2 id="contents">${escapeHtml(labels.contents)}</h2>
      <ol>${contentsHtml(chapters)}
      </ol>
    </nav>${chapters.map(chapterHtml).join("")}
  </main>
</body>
</html>
`;
}
