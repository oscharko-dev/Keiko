import { createContext } from "react";

// The host owns navigation, including in the migration banner several windows can show.
export const SearchModelSettingsContext = createContext<(() => void) | undefined>(undefined);
