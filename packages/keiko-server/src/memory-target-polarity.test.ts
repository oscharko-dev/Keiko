import { describe, expect, it } from "vitest";

import { agreesOnPolarity } from "./memory-target-polarity.js";
import { tokenize } from "./memory-target-resolver.js";

// The listed words are the person's words that also occur in the statement, read as the resolver
// reads them.
const agree = (
  words: readonly string[],
  target: string,
  statement: string,
  kind: "negation" | "alternative",
): boolean => agreesOnPolarity(tokenize(words.join(" ")), { target, statement }, kind, tokenize);

describe("agreesOnPolarity", () => {
  it.each([
    [["room", "loud"], "the room is loud", "the room is not loud", false],
    [["room", "loud"], "the room is not loud", "the room is not loud", true],
    [["room", "loud"], "the room isn't loud", "the room is not loud", true],
    [["filz"], "ich Filz wolle", "Ich will Filz nicht", false],
    [["filz"], "ich Filz nicht wolle", "Ich will Filz nicht", true],
    [["raum", "laut"], "der Raum laut ist", "weil der Raum nicht laut ist", false],
    [["floor", "quiet"], "the floor stays quiet", "the floor stays quiet without rugs", true],
    [
      ["room", "loud"],
      "the room is not loud",
      "the panels are not heavy but the room is loud",
      false,
    ],
    [["quiet"], "it is quiet", "it is not loud, and it is quiet", true],
    [["filz"], "Filz", "Kork, dafür kein Filz", false],
    [
      ["expensive", "maintain"],
      "it is expensive to maintain",
      "it is not slippery or expensive to maintain",
      false,
    ],
    [["teuer"], "es ist teuer", "es ist nicht rutschig oder teuer", false],
    [["coffee"], "coffee is fine", "I don't like tea and coffee is fine", true],
    [["coffee"], "coffee is fine", "I don't like tea or coffee is fine", true],
    [["kaffee"], "Kaffee ist okay", "Ich mag Tee nicht und Kaffee ist okay", true],
    [
      ["expensive", "maintain"],
      "it is expensive to maintain",
      "it is not slippery or it is expensive to maintain",
      true,
    ],
  ] as const)("compares negation by clause: %j %s / %s", (words, target, statement, expected) => {
    expect(agree(words, target, statement, "negation")).toBe(expected);
  });

  it.each([
    [["chose", "felt"], "I chose felt", "I chose cork over felt", false],
    [["chose", "felt"], "I chose felt", "Use cork over thick felt", false],
    [["felt"], "felt", "I chose cork instead of using felt", false],
    [["felt"], "felt", "Use cork without felt", false],
    [["filz", "wähle"], "ich Filz wähle", "Ich wähle Kork statt Filz", false],
    [["filz"], "Filz", "statt dem dicken Filz nehme ich Kork", false],
    [["kork", "filz", "wähle"], "ich Kork statt Filz wähle", "Ich wähle Kork statt Filz", true],
    [["chose", "cork"], "I chose cork", "I chose cork over felt", true],
    [["cork", "felt"], "cork over felt", "felt over cork", false],
    [["chose", "slate"], "I chose slate", "I chose cork over felt and slate", false],
    [["chose", "tile"], "I chose tile", "I chose cork over felt, slate and tile", false],
    [["chose", "wool"], "I chose wool", "Instead of felt, I chose wool", true],
    [["chose", "felt"], "I chose felt", "Instead of felt, I chose wool", false],
    [["chose", "wool"], "I chose wool", "Rather than felt, we chose wool", true],
    [["wähle", "wolle"], "ich Wolle wähle", "Statt Filz, ich wähle Wolle", true],
    [["gewählt", "wolle"], "ich Wolle gewählt habe", "Statt Filz, habe ich Wolle gewählt", true],
    [["filz", "gewählt"], "ich Filz gewählt habe", "Statt Filz, habe ich Wolle gewählt", false],
    [["chose", "wool"], "I chose wool", "Instead of felt, wool", false],
    [["chose", "wool"], "I chose wool", "Instead of felt for the walls, I chose wool", true],
    [["felt", "walls"], "felt for the walls", "Instead of felt for the walls, I chose wool", false],
    [["chose", "wool"], "I chose wool", "Instead of felt I chose wool", true],
    [["nehme", "wolle"], "ich Wolle nehme", "Statt Filz für die Wände nehme ich Wolle", true],
    [["nehme", "filz"], "ich Filz nehme", "Statt Filz für die Wände nehme ich Wolle", false],
    [["wolle"], "Wolle", "Statt Filz für die Wände, Wolle", false],
    [["chose", "support"], "I chose IT support", "I chose cork over felt and IT support", false],
    [["chose", "it"], "I chose it", "I chose cork over felt and it was cheap", true],
    [["chose", "it"], "I CHOSE IT", "I CHOSE CORK OVER FELT AND IT WAS CHEAP", true],
    [["chose", "wool"], "I chose wool", "I chose cork over felt, I should add, and wool", false],
    [["chose", "wool"], "I chose wool", "I chose cork over felt, I chose wool", true],
    [["wähle", "wolle"], "ich Wolle wähle", "Ich wähle Kork statt Filz, ich wähle Wolle", true],
    [["wähle", "wolle"], "ich Wolle wähle", "Ich wähle Kork statt Filz, wähle ich Wolle", true],
    [
      ["gewählt", "wolle"],
      "ich Wolle gewählt",
      "Ich habe Kork statt Filz gewählt, ich habe Wolle gewählt",
      true,
    ],
    [
      ["gewählt", "wolle"],
      "ich Wolle gewählt",
      "Ich habe Kork statt Filz gewählt, habe ich Wolle gewählt",
      true,
    ],
    [
      ["chosen", "wool"],
      "I have chosen wool",
      "I have chosen cork over felt, I have chosen wool",
      true,
    ],
    [["chose", "wool"], "I chose wool", "I chose cork over felt and chose wool", true],
    [
      ["gewählt", "kork", "wolle"],
      "ich Kork statt Wolle gewählt",
      "Ich habe Kork statt Filz gewählt, ich habe Wolle gewählt",
      false,
    ],
    [
      ["gewählt", "kork", "filz"],
      "ich Kork statt Filz gewählt",
      "Ich habe Kork statt Filz gewählt, ich habe Wolle gewählt",
      true,
    ],
    [
      ["gewählt", "kork", "wolle"],
      "ich Kork statt Wolle gewählt",
      "Ich habe Kork statt Filz gewählt, wir haben Wolle gewählt",
      false,
    ],
    [
      ["gewählt", "kork", "wolle"],
      "ich Kork statt Wolle gewählt",
      "Ich habe Kork statt Filz gewählt und habe Wolle gewählt",
      false,
    ],
    [
      ["wähle", "kork", "wolle"],
      "ich Kork statt Wolle wähle",
      "Ich wähle Kork statt Filz und wähle Wolle",
      false,
    ],
    [
      ["chosen", "cork", "wool"],
      "I have chosen cork over wool",
      "I have chosen cork over felt, I have chosen wool",
      false,
    ],
    [
      ["gewählt", "schiefer"],
      "ich Schiefer gewählt",
      "Ich habe Kork statt Filz und Schiefer gewählt",
      false,
    ],
    [["chosen", "wool"], "I've chosen wool", "I chose cork over felt, I've chosen wool", true],
    [
      ["chose", "cork", "wool"],
      "I chose cork over wool",
      "I chose cork over felt, I've chosen wool",
      false,
    ],
    [
      ["wähle", "kork", "schiefer"],
      "ich Kork statt Schiefer wähle",
      "Ich wähle Kork statt Filz und entscheide mich gegen Schiefer",
      true,
    ],
    [["cork", "slate"], "cork over slate", "cork over felt and decided against slate", true],
    [
      ["wähle", "kork", "schiefer"],
      "ich Kork statt Schiefer wähle",
      "Ich wähle Kork statt Filz und habe Schiefer nicht gewählt",
      true,
    ],
    [
      ["chose", "cork", "felt", "wool"],
      "I chose cork over felt, I chose wool",
      "I chose cork over felt and wool",
      false,
    ],
    [
      ["chose", "cork", "wool"],
      "I chose cork over wool",
      "I chose cork over felt, I chose wool",
      false,
    ],
    [
      ["wähle", "kork", "wolle"],
      "ich Kork statt Wolle wähle",
      "Ich wähle Kork statt Filz, ich wähle Wolle",
      false,
    ],
    [
      ["wähle", "kork", "filz"],
      "ich Kork statt Filz wähle",
      "Ich wähle Kork statt Filz, ich wähle Wolle",
      true,
    ],
    [
      ["wähle", "wolle"],
      "ich Wolle wähle",
      "Ich wähle Kork statt Filz, ich sage es gleich, und Wolle",
      false,
    ],
    [["keller"], "Keller", "Statt Filz, Kork, den ich im Keller habe, nehme ich Wolle", false],
    [["hassen"], "wir hassen", "Statt Filz, Kork, die wir hassen", false],
    [["wähle", "schiefer"], "ich Schiefer wähle", "Ich wähle Kork statt Filz und Schiefer", false],
    [["wähle", "schiefer"], "ich Schiefer wähle", "Ich wähle Kork statt Filz oder Schiefer", false],
    [["eiche", "esche"], "Eiche statt Esche", "Esche statt Eiche", false],
    [["chose", "wool"], "I chose wool", "I chose cork over felt for the walls or wool", false],
    [["chose", "wool"], "I chose wool", "I chose cork over felt for the walls, wool", false],
    [
      ["chose", "wool"],
      "I chose wool",
      "I chose cork over felt for the walls, wool for the floor",
      false,
    ],
    [
      ["wähle", "wolle"],
      "ich Wolle wähle",
      "Ich wähle Kork statt Filz für die Wände, Wolle",
      false,
    ],
    [
      ["chose", "slate"],
      "I chose slate",
      "I chose cork over felt for the walls, and I chose slate",
      true,
    ],
    [
      ["chose", "cork", "walls"],
      "I chose cork for the walls",
      "I chose cork over felt for the walls",
      true,
    ],
    [
      ["wähle", "wolle"],
      "ich Wolle wähle",
      "Ich wähle Kork statt Filz für die Wände oder Wolle",
      false,
    ],
    [
      ["wähle", "kork", "wände"],
      "ich Kork für die Wände wähle",
      "Ich wähle Kork statt Filz für die Wände",
      true,
    ],
    [["chose", "slate"], "I chose slate", "I chose cork over felt and I chose slate", true],
    [["bought", "slate"], "I bought slate", "I chose cork over felt and then I bought slate", true],
    [
      ["nehme", "schiefer"],
      "ich Schiefer nehme",
      "Ich wähle Kork statt Filz und ich nehme Schiefer",
      true,
    ],
  ] as const)("compares the rejected option: %j %s / %s", (words, target, statement, expected) => {
    expect(agree(words, target, statement, "alternative")).toBe(expected);
  });
});
