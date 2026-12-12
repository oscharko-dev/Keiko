import { Component, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { clientOnlyComponent } from "./client-only-component";

interface GreetingProps {
  readonly name: string;
}

function Greeting({ name }: GreetingProps): ReactNode {
  return <p>hello {name}</p>;
}

function Loading(): ReactNode {
  return <p>loading</p>;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class Boundary extends Component<{ readonly children: ReactNode }, { readonly error?: Error }> {
  override state: { readonly error?: Error } = {};
  static getDerivedStateFromError(error: Error): { readonly error: Error } {
    return { error };
  }
  override render(): ReactNode {
    return this.state.error === undefined ? (
      this.props.children
    ) : (
      <p>boundary: {this.state.error.message}</p>
    );
  }
}

describe("clientOnlyComponent", () => {
  it("renders the loading state, then the component through a state update", async () => {
    const chunk = deferred<typeof Greeting>();
    const Lazy = clientOnlyComponent<GreetingProps>(() => chunk.promise, { loading: Loading });
    render(<Lazy name="Ada" />);
    expect(screen.getByText("loading")).toBeInTheDocument();
    await act(async () => {
      chunk.resolve(Greeting);
      await chunk.promise;
    });
    expect(screen.getByText("hello Ada")).toBeInTheDocument();
  });

  it("renders a loaded component on its first render, without a loading state", async () => {
    const load = vi.fn(() => Promise.resolve(Greeting));
    const Lazy = clientOnlyComponent<GreetingProps>(load, { loading: Loading });
    await Lazy.preload();
    const view = render(<Lazy name="Bo" />);
    // The first committed tree already holds the component: no fallback, no Suspense reveal.
    expect(view.container.textContent).toBe("hello Bo");
    expect(screen.queryByText("loading")).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("prerenders its loading state without loading the component", () => {
    const load = vi.fn(() => Promise.resolve(Greeting));
    const Lazy = clientOnlyComponent<GreetingProps>(load, { loading: Loading });
    expect(load).not.toHaveBeenCalled();
    expect(renderToString(<Lazy name="Static" />)).toBe("<p>loading</p>");
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects preload, like a failed chunk, when the loader throws synchronously", async () => {
    const Lazy = clientOnlyComponent<GreetingProps>((): Promise<typeof Greeting> => {
      throw new Error("loader threw");
    });
    const preload = (): Promise<unknown> => Lazy.preload();
    expect(preload).not.toThrow();
    await expect(Lazy.preload()).rejects.toThrow("loader threw");
  });

  it("shares one load between preload and every mounted instance", async () => {
    const chunk = deferred<typeof Greeting>();
    const load = vi.fn(() => chunk.promise);
    const Lazy = clientOnlyComponent<GreetingProps>(load);
    const preload = Lazy.preload();
    render(
      <>
        <Lazy name="A" />
        <Lazy name="B" />
      </>,
    );
    await act(async () => {
      chunk.resolve(Greeting);
      await preload;
    });
    expect(screen.getByText("hello A")).toBeInTheDocument();
    expect(screen.getByText("hello B")).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("renders nothing while loading when no loading state is given", () => {
    const Lazy = clientOnlyComponent<GreetingProps>(() => new Promise(() => undefined));
    const view = render(<Lazy name="C" />);
    expect(view.container.textContent).toBe("");
  });

  it("hands a failed load to the nearest error boundary and retries on the next load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const load = vi
      .fn<() => Promise<typeof Greeting>>()
      .mockRejectedValueOnce(new Error("chunk failed"))
      .mockResolvedValue(Greeting);
    const Lazy = clientOnlyComponent<GreetingProps>(load, { loading: Loading });
    render(
      <Boundary>
        <Lazy name="D" />
      </Boundary>,
    );
    expect(await screen.findByText("boundary: chunk failed")).toBeInTheDocument();
    await expect(Lazy.preload()).resolves.toBe(Greeting);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("wraps a non-Error rejection in an Error for the boundary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Lazy = clientOnlyComponent<GreetingProps>(
      vi.fn<() => Promise<typeof Greeting>>().mockRejectedValue("plain"),
    );
    render(
      <Boundary>
        <Lazy name="E" />
      </Boundary>,
    );
    expect(
      await screen.findByText("boundary: A client component could not be loaded."),
    ).toBeInTheDocument();
  });
});
