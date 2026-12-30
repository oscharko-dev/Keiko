// Accept one leading UTF-8 byte order mark. Each reader validates the fields it consumes.
export function parsePackageManifestJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}
