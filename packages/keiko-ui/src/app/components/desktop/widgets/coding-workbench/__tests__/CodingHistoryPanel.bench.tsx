// Run with vitest bench --run --root packages/keiko-ui CodingHistoryPanel.bench.tsx.
// jsdom measures React and the DOM. Browser layout, painting and network time are outside the sample.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { bench, expect, vi } from "vitest";
import type { CodingHistoryTask } from "@oscharko-dev/keiko-contracts/bff-wire";
import { CodingHistoryPanel } from "../CodingHistoryPanel";
import { fetchCodingHistory } from "@/lib/coding-history-api";

vi.mock("@/lib/coding-history-api", () => ({
  fetchCodingHistory: vi.fn(),
  updateCodingTask: vi.fn(),
}));
const task: CodingHistoryTask = {
  id: "task-one",
  title: "Generate navigation tests",
  projectPath: "/projects/example",
  branch: "feature/navigation",
  workspaceId: "workspace-one",
  taskId: "task-one",
  modelId: "coding",
  status: "active",
  createdAt: 1,
  updatedAt: 2,
};

const payload = JSON.stringify(
  Array.from({ length: 2_000 }, (_, index) => ({
    ...task,
    id: `task-${String(index)}`,
    taskId: `task-${String(index)}`,
    workspaceId: `workspace-${String(index)}`,
    title: `Investigate parser case ${String(index)}`,
    branch: `feature/parser-${String(index)}`,
  })),
);

async function openHistory(): Promise<void> {
  vi.mocked(fetchCodingHistory).mockImplementationOnce(() => Promise.resolve(JSON.parse(payload)));
  await act(async () => {
    render(<CodingHistoryPanel onOpen={vi.fn()} onNew={vi.fn()} />);
  });
}

const samples = { throws: true, iterations: 5, time: 100, warmupIterations: 1, warmupTime: 0 };

function expectLastTask(): void {
  expect(screen.getByText("Investigate parser case 1999")).toBeTruthy();
}

bench(
  "mount, hydrate and unmount 2,000 active tasks",
  async () => {
    try {
      await openHistory();
      expectLastTask();
    } finally {
      cleanup();
    }
  },
  samples,
);

let search: HTMLElement;
bench(
  "narrow a branch search over 2,000 active tasks from eleven matches to one and back",
  () => {
    fireEvent.change(search, { target: { value: "parser-1999" } });
    expect(screen.queryByText("Investigate parser case 199")).toBeNull();
    expectLastTask();
    fireEvent.change(search, { target: { value: "parser-199" } });
    expect(screen.getByText("Investigate parser case 199")).toBeTruthy();
  },
  {
    ...samples,
    setup: async () => {
      await openHistory();
      expectLastTask();
      search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "parser-199" } });
    },
    teardown: cleanup,
  },
);
