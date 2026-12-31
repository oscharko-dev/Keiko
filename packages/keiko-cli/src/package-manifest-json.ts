// Accept one leading UTF-8 byte order mark. Each reader validates the fields it consumes.
export function parsePackageManifestJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}

// A rewrite keeps the mark the person's own file carried.
export function keepPackageManifestMark(source: string, rendered: string): string {
  return source.startsWith("\uFEFF") ? `\uFEFF${rendered}` : rendered;
}
