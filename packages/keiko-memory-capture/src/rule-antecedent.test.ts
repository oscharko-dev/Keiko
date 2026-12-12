import { describe, expect, it } from "vitest";

import { pronounAgreesWithSubject } from "./rule-antecedent.js";

describe("pronounAgreesWithSubject", () => {
  it.each([
    ["It must be done", ["my", "status"]],
    ["It must be done", ["my", "analysis"]],
    ["It must be done", ["my", "canvas"]],
    ["It must be done", ["my", "process"]],
    ["It must be done", ["my", "printer"]],
    ["It must be done", ["my", "series"]],
    ["It must be inspected", ["my", "aircraft"]],
    ["They must be done", ["my", "reports"]],
    ["They must be done", ["my", "invoices"]],
    ["They must be done", ["my", "people"]],
    ["They must be done", ["my", "children"]],
    ["They must be done", ["my", "data"]],
    ["They must be fed daily", ["my", "geese"]],
    ["They must be fed daily", ["my", "mice"]],
    ["They must be inspected", ["my", "aircraft"]],
    ["They must be inspected", ["our", "salesmen"]],
    ["They must be watered", ["my", "cacti"]],
    ["They must be checked", ["my", "criteria"]],
    ["They must be fed daily", ["my", "sheep"]],
    ["Es muss erledigt werden", ["mein", "Notizbuch"]],
    ["Sie muss erledigt werden", ["meine", "Mappe"]],
    ["Sie müssen erledigt werden", ["meine", "Berichte"]],
    ["Sie bleiben offen", ["meine", "Berichte"]],
    ["Sie muss die Belegnummer enthalten", ["meine", "Rechnung"]],
    ["Sie müssen die Belegnummer enthalten", ["meine", "Rechnungen"]],
    ["Sie müssen geprüft werden", ["unsere", "Abrechnungen"]],
  ])("binds %s to %j", (rule, subject) => {
    expect(pronounAgreesWithSubject(rule, subject)).toBe(true);
  });

  it.each([
    ["They must approve all expenses", ["my", "printer"]],
    ["They must be done", ["my", "status"]],
    ["It must show the currency", ["my", "invoices"]],
    ["They must be cleaned", ["my", "keyboard"]],
    ["They must be checked", ["my", "pizza"]],
    ["They must be checked", ["my", "schema"]],
    ["They must be checked", ["my", "idea"]],
    ["They must be checked", ["my", "taxi"]],
    ["They must be checked", ["my", "specimen"]],
    ["It must be watered weekly", ["my", "cacti"]],
    ["It must be checked", ["my", "criteria"]],
    ["It must be inspected", ["our", "salesmen"]],
    ["Sie müssen alle Ausgaben genehmigen", ["meinen", "Drucker"]],
    ["Sie müssen alle Ausgaben genehmigen", ["mein", "Notizbuch"]],
    ["Es muss datiert sein", ["meine", "Berichte"]],
    ["Es muss datiert sein", ["unsere", "Mappe"]],
    ["Sie müssen immer die Belegnummer enthalten", ["meine", "Rechnung"]],
    ["Sie müssen geprüft werden", ["unsere", "Abrechnung"]],
    ["Sie müssen erledigt werden", ["meine", "Steuererklärung"]],
    ["Sie müssen geprüft werden", ["meine", "Universita\u0308t"]],
  ])("refuses %s for %j", (rule, subject) => {
    expect(pronounAgreesWithSubject(rule, subject)).toBe(false);
  });
});
