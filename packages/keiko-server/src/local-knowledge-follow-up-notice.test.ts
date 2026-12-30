import { describe, expect, it } from "vitest";
import { followUpSearchNotice } from "./local-knowledge-grounded-qa.js";

describe("saved Knowledge Pod search notice", () => {
  it.each([0, 2])("records a failed search after %i new passages", (count) => {
    const followUpSearch = {
      outcome: "search-failed" as const,
      searchCount: 2,
      addedReferenceCount: count,
      query: "private search terms",
    };
    expect(followUpSearchNotice({ followUpSearch })).toEqual({ followUpSearchFailed: true });
  });

  it("records additional passages without the model query or passage bodies", () => {
    const followUpSearch = {
      outcome: "answered-after-search" as const,
      searchCount: 1,
      addedReferenceCount: 2,
      query: "private search terms",
    };
    expect(followUpSearchNotice({ followUpSearch })).toEqual({ followUpSearchAddedPassages: true });
  });

  it("omits a notice on old answers and on a search that found nothing new", () => {
    expect(followUpSearchNotice({})).toEqual({});
    expect(
      followUpSearchNotice({
        followUpSearch: {
          outcome: "stopped-no-new-evidence",
          searchCount: 1,
          addedReferenceCount: 0,
        },
      }),
    ).toEqual({});
  });
});
