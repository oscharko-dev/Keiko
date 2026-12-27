import { describe, expect, it } from "vitest";

import { redact, redactCredentialShapes } from "./redaction.js";
import { redactPackageLogins } from "./redaction-package-credentials.js";

// Package tools keep logins in their own file formats. Every value here is invented.
const SECRET = Buffer.from("invented:login-value").toString("base64");

const SHAPES: readonly (readonly [string, string])[] = [
  ["npm basic login", `//nexus.example/repository/npm/:_auth=${SECRET}`],
  ["npm token", `//nexus.example/repository/npm/:_authToken=${SECRET}`],
  ["npm password", `_password=${SECRET}`],
  ["npm environment", `npm_config__auth=${SECRET}`],
  ["Maven password", `<password>${SECRET}</password>`],
  ["Maven passphrase", `<server><passphrase>${SECRET}</passphrase></server>`],
  ["Gradle property", `nexusPassword=${SECRET}`],
  ["Gradle proxy property", `systemProp.https.proxyPassword=${SECRET}`],
  ["netrc on one line", `machine nexus.example login builder password ${SECRET}`],
  ["netrc on three lines", `machine nexus.example\n  login builder\n  password ${SECRET}`],
  ["netrc with the password first", `machine nexus.example password ${SECRET} login builder`],
  ["netrc with an account", `machine nexus.example login b account a password ${SECRET}`],
  ["npm token with spaces", `_authToken = ${SECRET}`],
  ["proxy property with spaces", `systemProp.https.proxyPassword = ${SECRET}`],
  ["property with punctuation", `nexusPassword=Sup3r;(${SECRET})`],
  ["Maven CDATA password", `<password><![CDATA[${SECRET}]]></password>`],
];

const ORDINARY: readonly string[] = [
  "const nexusPassword = readPassword();",
  "  userPassword=resolvePassword(input)",
  "if (_auth=== undefined) return;",
  "<password>${env.NEXUS_PASSWORD}</password>",
  "systemProp.https.proxyPassword=${proxyPassword}",
  "The machine asks for a login and a password before it starts.",
  "element <password> is required",
  "resetPassword=true",
  "const _auth=useAuth",
  "default login page password reset",
  "private _auth = options.auth;",
  "let _auth = null;",
  "const _auth = this.auth2",
  "dbPassword=props.password",
  'dbPassword="$1"',
];

describe("the logins of package tools in serialized text", () => {
  // The floor also runs over serialized JSON: what stays in the raw text stays there too.
  it.each(["    _auth = None\n    x = 1", "_password = value\n", "<password>\n  x\n</password>"])(
    "judges %j like the raw text",
    (text) => {
      expect(redactCredentialShapes(text)).toBe(text);
      const serialized = JSON.stringify(text);
      expect(redactCredentialShapes(serialized)).toBe(serialized);
    },
  );

  // A repeated start must not make the next one scan the rest again. The test's time limit is the
  // check: a quadratic pattern takes minutes here.
  it.each(["/_auth=", "<password><![CDATA[", "password=", "machine "])(
    "stays linear for a repeated %j",
    (start) => {
      const text = `${start.repeat(40_000)}(`;
      expect(redactCredentialShapes(text).length).toBeGreaterThan(0);
    },
  );
});

describe.each([
  ["redact", redact],
  ["redactCredentialShapes", redactCredentialShapes],
] as const)("%s and the logins of package tools", (_name, project) => {
  it.each(SHAPES)("masks the %s", (_label, text) => {
    const masked = project(text);
    expect(masked).not.toContain(SECRET);
    expect(masked).toContain("[REDACTED]");
  });

  it.each(ORDINARY)("leaves ordinary text alone: %s", (text) => {
    expect(project(text)).toBe(text);
  });
});

describe("dotted and punctuated passwords", () => {
  it.each([
    "password=Tr;0ub4dor&3",
    "db.password=abc,XyZ!9#q",
    "db.password=Pass)w0rd!",
    "machine h login u password Kx;9!qpz#2",
    "password=Summer.Time",
    "db.password=abc.def.ghi",
    "systemProp.https.proxyPassword=my.secret.pw",
    "//registry.example/:_authToken=abcd.efgh.ijkl",
    "<password>C:\\new\\temp</password>",
  ])("masks the login in %s", (line) => {
    expect(redactPackageLogins(line)).toContain("[REDACTED]");
  });
});
