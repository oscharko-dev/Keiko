import { vi } from "vitest";
import type { JiraProviderActivity } from "./jiraManagedProvider.js";

export const jiraProviderTestActivity: JiraProviderActivity = {
  recordCall: vi.fn(),
  recordReleaseScopeRefusal: vi.fn(),
};
