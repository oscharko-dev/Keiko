import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
  readonly headers: Headers;
}

/**
 * The server's side of the contract (keiko-server chat-turn-page.ts): it opens one stream per page
 * key, answers a turn for that page short, and frames the turn's response on the stream. Like
 * `fetch`, it rejects a request whose signal aborts.
 */
export class ChatPageServer {
  public readonly sent: Sent[] = [];
  public pageAnswer: () => Response | Promise<Response> = () => this.openStream();
  public turnAnswer: (sent: Sent) => Response | Promise<Response> = () =>
    new Response(null, { status: 202, headers: { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_CARRIED } });
  public left: boolean[] = [];
  public leaveStatus = 200;
  public openPages = 0;
  private stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly encoder = new TextEncoder();

  public readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const sent = { url, init, headers: new Headers(init.headers) };
    this.sent.push(sent);
    init.signal?.throwIfAborted();
    if (url === CHAT_TURN_PAGE_PATH) return this.answerPage(init.signal);
    if (url === CHAT_TURN_PAGE_LEAVE_PATH)
      return Response.json({ left: this.left.shift() ?? true }, { status: this.leaveStatus });
    return this.turnAnswer(sent);
  };

  public of(url: string): Sent[] {
    return this.sent.filter((sent) => sent.url === url);
  }

  public frame(event: string, data: Record<string, unknown>): void {
    this.raw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public raw(text: string): void {
    this.stream?.enqueue(this.encoder.encode(text));
  }

  public answer(key: string, status: number, text: string, contentType = "application/json"): void {
    this.frame("mux-head", {
      key,
      status,
      headers: { "content-type": contentType, "x-keiko-correlation-id": key },
    });
    this.frame("mux", { key, text });
    this.frame("mux-end", { key });
  }

  public dropPage(): void {
    this.stream?.error(new TypeError("connection reset"));
    this.openPages -= 1;
  }

  private async answerPage(signal: AbortSignal | null | undefined): Promise<Response> {
    const response = await this.pageAnswer();
    signal?.addEventListener("abort", () => {
      this.openPages -= 1;
      this.stream?.error(signal.reason);
      this.stream = undefined;
    });
    return response;
  }

  private openStream(): Response {
    this.openPages += 1;
    const body = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        this.stream = controller;
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  }
}
