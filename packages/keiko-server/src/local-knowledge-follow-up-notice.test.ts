import { describe, expect, it } from "vitest";
import { followUpSearchNotice } from "./local-knowledge-grounded-qa.js";

describe("saved Knowledge Pod search notice", () => {
  it.each([0, 2])("carries a failed search after %i added passages without search text", (count) => {
    const followUpSearch = {
      outcome: "search-failed" as const,
      searchCount: 2,
      addedReferenceCount: count,
      query: "private search terms",
    };
    expect(followUpSearchNotice({ followUpSearch })).toEqual({ followUpSearchFailed: true });
  });

  it("omits a notice on old answers and on a search that found nothing new", () => {
    expect(followUpSearchNotice({})).toEqual({});
    expect(
      followUpSearchNotice({
        followUpSearch: { outcome: "stopped-no-new-evidence", searchCount: 1, addedReferenceCount: 0 },
      }),
    ).toEqual({});
  });
});
