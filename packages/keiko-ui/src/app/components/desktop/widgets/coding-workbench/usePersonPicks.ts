import { useMemo, useReducer } from "react";

export interface PersonPicks {
  /** Grows with every choice the person makes in the pickers; Keiko's own reads never move it. */
  readonly count: number;
  readonly counted: <A extends unknown[]>(pick: (...args: A) => void) => (...args: A) => void;
}

/**
 * Tells a person's pick from a value that only finished loading: both can turn "nothing" into a
 * branch or a model, and only the pick gives up a waiting Start.
 */
export function usePersonPicks(): PersonPicks {
  const [count, countPick] = useReducer((current: number) => current + 1, 0);
  const counted = useMemo(
    () =>
      <A extends unknown[]>(pick: (...args: A) => void) =>
      (...args: A): void => {
        countPick();
        pick(...args);
      },
    [],
  );
  return { count, counted };
}
