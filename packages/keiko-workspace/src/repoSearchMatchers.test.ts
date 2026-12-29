import { describe, expect, it } from "vitest";
import type { RetrievalQuery } from "@oscharko-dev/keiko-contracts/connected-context";

import {
  buildMatcher,
  fingerprintFor,
  lineLooksLikeSymbolDefinition,
  normalizeNaturalLanguageToken,
} from "./repoSearchMatchers.js";

describe("trusted literal query interpretation", () => {
  it("accepts bounded explicit terms independently of long surrounding question text", () => {
    const query = nlq(`${"context ".repeat(1000)} Which code handles LateCrashProbe?`);
    const interpretation = { kind: "literal" as const, terms: ["LateCrashProbe"] };
    expect(buildMatcher(query, interpretation).match("LateCrashProbe actual evidence")).toBe(1);
    expect(fingerprintFor(query, interpretation)).toMatch(/^[a-f0-9]{16}$/u);
    expect(fingerprintFor(query, interpretation)).not.toBe(
      fingerprintFor({ ...query, text: `${query.text} changed` }, interpretation),
    );
    expect(() => buildMatcher({ ...query, kind: "exact-symbol" }, { kind: "literal" })).toThrow(
      "literal targets too long",
    );
  });

  it.each([["x".repeat(4097)], ["x".repeat(2048), "y".repeat(2048)]])(
    "rejects oversized literal targets before constructing a matcher or fingerprint",
    (...terms) => {
      const interpretation = { kind: "literal" as const, terms };
      expect(() => buildMatcher(nlq("target"), interpretation)).toThrow("literal targets too long");
      expect(() => fingerprintFor(nlq("target"), interpretation)).toThrow(
        "literal targets too long",
      );
    },
  );
  it("deduplicates identical literal terms before applying the aggregate input bound", () => {
    const target = "x".repeat(4096);
    const query = nlq(target);
    const interpretation = { kind: "literal" as const, terms: [target, target] };
    expect(buildMatcher(query, interpretation).match(target)).toBe(1);
    expect(fingerprintFor(query, interpretation)).toBe(
      fingerprintFor(query, { kind: "literal", terms: [target] }),
    );
  });
  it("preserves differently cased targets in case-sensitive literal searches", () => {
    const query = { ...nlq("Needle needle"), caseSensitive: true };
    const matcher = buildMatcher(query, { kind: "literal", terms: ["Needle", "needle"] });
    expect(matcher.match("Needle")).toBe(1);
    expect(matcher.match("needle")).toBe(1);
    expect(matcher.match("NEEDLE")).toBe(0);
  });
  it("matches spaces and punctuation literally without regex expansion", () => {
    const query = { ...nlq("( ".repeat(100)), kind: "exact-symbol" as const };
    expect(buildMatcher(query, { kind: "literal" }).match(query.text)).toBe(1);
    expect(() => buildMatcher(query)).toThrow("whitespace");
    expect(fingerprintFor(query, { kind: "literal" })).not.toBe(fingerprintFor(query));
  });
  it("keeps multiple trusted literal targets atomic in a natural-language lookup", () => {
    const query = nlq("LAB_SCALE_NOT_PRESENT_924617 LAB_DIRECTORY_DIST");
    const interpretation = {
      kind: "literal" as const,
      terms: ["LAB_SCALE_NOT_PRESENT_924617", "LAB_DIRECTORY_DIST"],
    };
    const matcher = buildMatcher(query, interpretation);
    expect(matcher.match("LAB_SCALE_TARGET LAB_DIRECTORY_OUT")).toBe(0);
    expect(matcher.match("LAB_DIRECTORY_DIST 17 bar")).toBeGreaterThan(0);
    expect(matcher.match("LAB_SCALE_NOT_PRESENT_924617 actual evidence")).toBeGreaterThan(0);
    expect(fingerprintFor(query, interpretation)).not.toBe(fingerprintFor(query));
    expect(
      buildMatcher({ ...query, caseSensitive: true }, interpretation).match("lab_directory_dist"),
    ).toBe(0);
    expect(fingerprintFor(query, { ...interpretation, terms: ["other target"] })).not.toBe(
      fingerprintFor(query, interpretation),
    );
    expect(() => buildMatcher({ ...query, kind: "regex" }, interpretation)).toThrow("exact-text");
  });

  it.each([
    ["\\-", "-"],
    ["\\_", "_"],
    ["\\:", ":"],
    ["items{", "items{"],
    ["[\\B]", "B"],
  ])("finds the legacy search pattern %s in repository text", (source, literal) => {
    const matcher = buildMatcher({ ...nlq(source), kind: "regex" });
    expect(matcher.match(literal)).toBeGreaterThan(0);
  });

  it("cannot turn the regex lane into a bypass of its canonical safety gate", () => {
    const query = { ...nlq("(a+)+"), kind: "regex" as const };
    expect(() => buildMatcher(query)).toThrow("unsafe");
    expect(() => buildMatcher(query, { kind: "literal" })).toThrow("exact-text");
    expect(() => buildMatcher({ ...query, text: "x".repeat(201) })).toThrow("too long");
  });
});

function nlq(text: string): RetrievalQuery {
  return {
    kind: "natural-language",
    text,
    caseSensitive: false,
    maxResults: 100,
    emittedAtMs: 0,
  };
}

describe("normalizeNaturalLanguageToken", () => {
  it("strips leading/trailing punctuation while preserving internal punctuation", () => {
    expect(normalizeNaturalLanguageToken("ADR-0022")).toBe("ADR-0022");
    expect(normalizeNaturalLanguageToken("-ADR-0022-")).toBe("ADR-0022");
    expect(normalizeNaturalLanguageToken("file.ts")).toBe("file.ts");
    expect(normalizeNaturalLanguageToken(".file.ts.")).toBe("file.ts");
    expect(normalizeNaturalLanguageToken("!!!hello???")).toBe("hello");
    expect(normalizeNaturalLanguageToken("")).toBe("");
    expect(normalizeNaturalLanguageToken("???")).toBe("");
    expect(normalizeNaturalLanguageToken("héllo")).toBe("héllo");
  });

  // SonarCloud S8786: the trailing strip used to be the unanchored `[^\p{L}\p{N}]+$`. Without a
  // `^` anchor, the engine retries the match at every position inside a long non-alphanumeric run
  // before concluding there is no match at the string's end — quadratic in input length. Keep the
  // adversarial shape as a functional regression fixture; static analysis owns the performance
  // detection without a host-load-sensitive timer.
  //
  // The adversarial input MUST start with an alphanumeric character. A run of non-alnum
  // characters at the very START of the string (e.g. `"!".repeat(60_000) + "a"`) is fully
  // consumed by the (always-safe, `^`-anchored) leading strip before the previously-vulnerable
  // trailing strip ever sees more than a 1-character string — that shape exercises no quadratic
  // behavior at all, on either the old or the new implementation. Anchoring the run between two
  // alphanumeric characters (`"x" + "!"*60_000 + "a"`) means the leading strip matches nothing
  // (the string already starts with an alnum char), so the full 60,000-character run reaches the
  // trailing-strip logic — this is what actually reproduces the O(n^2) blowup on the old
  // `[^\p{L}\p{N}]+$` pattern (~1.8s at 60k characters on the pre-fix code).
  it("handles a long embedded non-alphanumeric run bounded by alnum chars (regression for SonarCloud S8786)", () => {
    const adversarial = `x${"!".repeat(60_000)}a`;
    const result = normalizeNaturalLanguageToken(adversarial);
    // Internal punctuation between two alphanumeric characters is preserved (same contract as the
    // "ADR-0022" case above) — the string is unchanged because there is nothing to strip at
    // either end.
    expect(result).toBe(adversarial);
  });
});

describe("contextual compound subject scoring", () => {
  it.each(["Datura-Partner", "Maple-Account"])(
    "ranks a complete word compound above its generic fragment: %s",
    (subject) => {
      const [name, fragment] = subject.split("-");
      const matcher = buildMatcher(nlq(`Welche Bedingungen gelten für ${subject}?`));
      const complete = matcher.match(`Approved ${String(name)} ${String(fragment)} conditions.`);
      const partial = matcher.match(`Unrelated ${String(fragment)} conditions.`);
      expect(complete).toBeGreaterThan(partial);
    },
  );

  it("keeps explicitly literal hyphenated identifiers distinct from their separate words", () => {
    const query = nlq("Describe re-sign rather than resign or re sign.");
    const literal = buildMatcher(query, { kind: "literal", terms: ["re-sign"] });
    expect(literal.match("re-sign the document")).toBe(1);
    expect(literal.match("resign from office")).toBe(0);
    expect(literal.match("re sign the document")).toBe(0);
    expect(buildMatcher({ ...query, kind: "exact-symbol", text: "re-sign" }).match("resign")).toBe(
      0,
    );
  });

  it("gives known hyphenated domain aliases the same full match as their canonical spelling", () => {
    const matcher = buildMatcher(nlq("front-end"));
    expect(matcher.match("web ui client")).toBe(1);
  });

  const question =
    "For Unit-G42, how long may a shipment wait, what happens afterward, and who records the event?";

  it("retains full-question matches while rewarding observed complete subject spellings", () => {
    const matcher = buildMatcher(nlq(question));
    expect(matcher.match("# Unit-G42 shipment policy")).toBe(1);
    expect(matcher.match("# Different shipment policy")).toBeGreaterThan(0);
    expect(matcher.match("# Different shipment policy")).toBeLessThan(1);
    expect(matcher.match("# Unit-G99 policy")).toBeLessThan(1);
    expect(matcher.match("# Unrelated subject")).toBe(0);
  });

  it("honors case-sensitive compound evidence without requiring exact hints", () => {
    const matcher = buildMatcher({ ...nlq(question), caseSensitive: true });
    expect(matcher.match("# Unit-G42 shipment policy")).toBe(1);
    expect(matcher.match("# unit-g42 shipment policy")).toBeLessThan(1);
    expect(matcher.match("A shipment may wait.")).toBeGreaterThan(0);
  });

  it.each(["A", "λ", "𐐀", "\u0301", "7", "٣", "_", "-"])(
    "does not reward a compound joined to the prefix or suffix %s",
    (continuation) => {
      const matcher = buildMatcher(nlq(question));
      expect(matcher.match(`# ${continuation}Unit-G42 shipment policy`)).toBeLessThan(1);
      expect(matcher.match(`# Unit-G42${continuation} shipment policy`)).toBeLessThan(1);
    },
  );

  it.each(["(Unit-G42)", "Unit-G42,", "docs/Unit-G42.md", "Unit-G42: approved"])(
    "rewards a complete spelling separated by punctuation or filename boundaries: %s",
    (spelling) => {
      expect(buildMatcher(nlq(question)).match(spelling)).toBe(1);
    },
  );

  it.each(["SHA-256", "UTF-8", "production-ready-24-7"])(
    "does not turn the absent hint %s into a literal-only search",
    (hint) => {
      const matcher = buildMatcher(nlq(`Explain ${hint} digest calculation.`));
      expect(matcher.match("export function digest() { return compute(); }")).toBeGreaterThan(0);
      const literal = buildMatcher(nlq(hint), { kind: "literal", terms: [hint] });
      expect(literal.match("export function digest() { return compute(); }")).toBe(0);
    },
  );
});

describe("buildMatcher definition intent scoring", () => {
  it.each([
    "Cite implementation files and lines.",
    "Include source file paths and line numbers.",
    "Zitiere Implementierungsdateien und Zeilennummern.",
  ])("does not rank citation-output terms as the requested source subject: %s", (directive) => {
    const subject = "Trace request authorization through policy enforcement.";
    const plain = buildMatcher(nlq(subject));
    const cited = buildMatcher(nlq(`${subject} ${directive}`));
    for (const line of ["const lines = [];", "function authorizeRequest(policy) {"]) {
      expect(cited.match(line)).toBe(plain.match(line));
    }
  });

  it("preserves a definition question followed by a citation directive", () => {
    const subject = "Where is handler defined?";
    const plain = buildMatcher(nlq(subject));
    const cited = buildMatcher(nlq(`${subject} Cite implementation files and lines.`));
    expect(cited.match("function handler() {")).toBe(plain.match("function handler() {"));
    expect(cited.match("function handler() {")).toBeGreaterThan(cited.match("handler reference"));
  });

  it("keeps named source subjects inside citation requests", () => {
    const matcher = buildMatcher(nlq("Cite the implementation of authorizeRequest."));
    expect(matcher.match("function authorizeRequest(policy) {")).toBeGreaterThan(
      matcher.match("authorizeRequest reference"),
    );
  });

  it("matches typed declarations without unbounded whitespace backtracking", () => {
    expect(
      lineLooksLikeSymbolDefinition(
        "public Task<Result<User>> loadUser(UserId id) {",
        "loadUser",
        false,
      ),
    ).toBe(true);
    const adversarial = `T${" ".repeat(40_000)}missing`;
    expect(lineLooksLikeSymbolDefinition(adversarial, "loadUser", false)).toBe(false);
    expect(lineLooksLikeSymbolDefinition("Return loadUser() {", "loadUser", false)).toBe(true);
  });

  it("does not classify JavaScript unary-expression calls as typed declarations", () => {
    for (const prefix of ["void", "typeof", "delete"]) {
      expect(lineLooksLikeSymbolDefinition(`${prefix} loadUser()`, "loadUser", false)).toBe(false);
    }
    expect(
      lineLooksLikeSymbolDefinition("public Task<User> loadUser(UserId id) {", "loadUser", false),
    ).toBe(true);
  });

  it.each([
    "value instanceof loadUser()",
    '"loadUser" in loadUser()',
    "for (const value of loadUser()) {}",
    "else loadUser()",
    "do loadUser()",
    "case loadUser():",
    "default loadUser()",
    "with loadUser()",
    "assert loadUser()",
    "raise loadUser()",
  ])("does not classify control-flow calls as typed declarations: %s", (line) => {
    expect(lineLooksLikeSymbolDefinition(line, "loadUser", false)).toBe(false);
  });

  it("recognizes implemented JVM and .NET void methods without admitting unary calls", () => {
    expect(
      lineLooksLikeSymbolDefinition(
        "void handleRequest(Request request) {",
        "handleRequest",
        false,
      ),
    ).toBe(true);
    expect(
      lineLooksLikeSymbolDefinition(
        "public void handleRequest(Request request) {",
        "handleRequest",
        false,
      ),
    ).toBe(true);
    expect(
      lineLooksLikeSymbolDefinition(
        "internal async void HandleRequest(Request request) => await dispatch(request);",
        "HandleRequest",
        false,
      ),
    ).toBe(true);
    expect(
      lineLooksLikeSymbolDefinition(
        "public abstract void handleRequest(Request request);",
        "handleRequest",
        false,
      ),
    ).toBe(true);
    expect(lineLooksLikeSymbolDefinition("void handleRequest()", "handleRequest", false)).toBe(
      false,
    );
  });

  it("does not classify Go goroutine or deferred calls as declarations", () => {
    expect(lineLooksLikeSymbolDefinition("go handler()", "handler", false)).toBe(false);
    expect(lineLooksLikeSymbolDefinition("defer handler()", "handler", false)).toBe(false);
  });

  it.each([
    "// function loadUser() {}",
    "# function loadUser() {}",
    "/* function loadUser() {} */",
    'const documentation = "function loadUser() {}";',
  ])("does not classify commented or quoted examples as definitions: %s", (line) => {
    expect(lineLooksLikeSymbolDefinition(line, "loadUser", false)).toBe(false);
  });

  it("recognizes Go receiver methods and JavaScript shorthand methods as definitions", () => {
    expect(
      lineLooksLikeSymbolDefinition(
        "func (service *PaymentService) authorize(payment Payment) error {",
        "authorize",
        false,
      ),
    ).toBe(true);
    expect(lineLooksLikeSymbolDefinition("async authorize(payment) {", "authorize", false)).toBe(
      true,
    );
    expect(
      lineLooksLikeSymbolDefinition(
        "authorize(payment: Payment): Promise<Result> {",
        "authorize",
        false,
      ),
    ).toBe(true);
    expect(
      lineLooksLikeSymbolDefinition(
        "abstract authorize(payment: Payment): Promise<Result>;",
        "authorize",
        false,
      ),
    ).toBe(true);
    expect(
      lineLooksLikeSymbolDefinition(
        "public PaymentService() => initialize();",
        "PaymentService",
        false,
      ),
    ).toBe(true);
  });

  it("boosts lowercase symbol definitions over references", () => {
    const matcher = buildMatcher(nlq("Where is handler defined?"));

    expect(matcher.match("function handler() {")).toBeGreaterThan(
      matcher.match("handler is called by the request router"),
    );
  });

  it("boosts JVM and .NET class declarations over plain references", () => {
    const matcher = buildMatcher(nlq("Where is PaymentService defined?"));
    const reference = matcher.match("PaymentService registry entry");
    expect(matcher.match("public final class PaymentService {")).toBeGreaterThan(reference);
    expect(
      matcher.match("internal sealed partial class PaymentService : BaseService {"),
    ).toBeGreaterThan(reference);
  });

  it("boosts declarations behind the complete supported modifier chain", () => {
    const matcher = buildMatcher(nlq("Where is PaymentService defined?"));
    const reference = matcher.match("PaymentService registry entry");

    expect(
      matcher.match("export default declare readonly static class PaymentService {"),
    ).toBeGreaterThan(reference);
    expect(
      matcher.match("private protected async const PaymentService = create();"),
    ).toBeGreaterThan(reference);
  });

  it("boosts Python, Go, and Rust function/type declarations over plain references", () => {
    const matcher = buildMatcher(nlq("Where is reconcileOrder defined?"));
    const reference = matcher.match("reconcileOrder appears in a comment");
    expect(matcher.match("def reconcileOrder(order):")).toBeGreaterThan(reference);
    expect(matcher.match("func reconcileOrder(order Order) error {")).toBeGreaterThan(reference);
    expect(matcher.match("fn reconcileOrder(order: Order) -> Result<()> {")).toBeGreaterThan(
      reference,
    );
  });

  it("recognizes German definition intent", () => {
    const matcher = buildMatcher(nlq("Wo ist PaymentService definiert?"));
    const reference = matcher.match("PaymentService registry entry");
    expect(matcher.match("export class PaymentService {")).toBeGreaterThan(reference);
  });

  it("ranks English architecture decisions for an equivalent German question", () => {
    const matcher = buildMatcher(
      nlq(
        "Welche drei Autonomie-Modi definiert ADR-0129, und welche zentrale Human-Control-Invariante gilt für Repository-Arbeit?",
      ),
    );
    const modes = matcher.match(
      "Every autonomy-capable surface is governed by the three modes defined in ADR-0129.",
    );
    const adjacentDecision = matcher.match(
      "For repository work targeting dev, accepted task authority permits branch commits.",
    );

    expect(modes).toBeGreaterThan(adjacentDecision);
  });

  it("prefers an exact document reference over another record in the same series", () => {
    const matcher = buildMatcher(nlq("What does ADR-0129 define?"));

    expect(matcher.match("ADR-0129 defines the authority model.")).toBeGreaterThan(
      matcher.match("ADR-0135 defines the delivery model."),
    );
  });

  it("boosts a route declaration for German call-path questions without a definition verb", () => {
    const matcher = buildMatcher(nlq("Prüfe POST /api/chats/messages/grounded: Route zum Handler"));
    const mention = matcher.match("POST /api/chats/messages/grounded route handler documentation");
    const declaration = matcher.match(
      '{ method: "POST", pattern: "/api/chats/messages/grounded", handler: handleGroundedAsk },',
    );

    expect(declaration).toBeGreaterThan(mention);
  });

  it.each([
    '[HttpGet("/orders/{order_id}")] public IActionResult GetOrder() {',
    '#[get("/orders/{order_id}")] async fn get_order() {',
    '.route("/orders/{order_id}", get(get_order))',
  ])("boosts polyglot route declaration syntax: %s", (line) => {
    const matcher = buildMatcher(nlq("Trace GET /orders/{order_id} to its handler"));
    const mention = matcher.match("GET /orders/{order_id} is documented for API consumers");

    expect(matcher.match(line)).toBeGreaterThan(mention);
  });
});
