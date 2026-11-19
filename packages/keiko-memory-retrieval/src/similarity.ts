// Cosine similarity over two embedding vectors. Memory recall no longer has a diversity stage
// (the MMR reorder was removed, #4228); capture-time dedup and linking in keiko-server still use it.

// Cosine in [0,1], clamped like the rest of the stack (negative => 0). Length-mismatch / zero vector
// => 0 (no similarity).
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  const c = dot / (Math.sqrt(na) * Math.sqrt(nb));
  if (c <= 0) return 0;
  return Math.min(c, 1);
}
