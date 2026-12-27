# Installed vector service qualification

LAB-0036 loads the retrieval package from the installed Keiko artifact. The native lane uses the
USearch addon verified against the installed package's runtime manifest. The test owns its generated
entries and exercises the installed service below, at and above the 20,000-row boundary.

An independent cosine calculation checks the exact results and the nearest result of six concurrent
ANN queries against one cold partition. Namespace-specific IDs distinguish two large partitions.
Each fits the per-index estimate. Together they exceed the cache budget. The first partition must load
again after the second becomes resident. An oversized partition is refused before its entries load.
The receipt records estimated bytes and the separately bounded process RSS delta.

The controls substitute a wrong mode and a result from another query and suppress the observed
reload. The RSS limit is checked against a constant one byte above it, which tests the comparison and
not the measurement. Tightening an exact index's request budget by one byte also
forces a live refusal. This instrument covers the vector service independently of document
ingestion, connections and the browser.

Provision the supported runtime for the current host with the repository's `npm run
provision:usearch`. Use a qualified installed artifact and a fresh output path.

```sh
node scripts/testing/release-lab/vectors/verify.mjs --artifact /absolute/install/artifact.json --out /absolute/results/vector.json
```

Record a receipt on each supported macOS and Windows runtime target. A host without an approved
native runtime fails this lane. Compare the receipt's platform, artifact integrity and lab version
before using it as release evidence.
