import { DeviceActionError } from "./types.js";

// Small HTTP client for WebDriverAgent. The base URL is the WdaRunner's loopback
// listener. WDA answers {"value": ...}; errors carry value.error / value.message.

export type WdaButton = "home" | "volumeUp" | "volumeDown";

export interface WdaWindowSize {
  width: number;
  height: number;
}

interface WdaResponse {
  status: number;
  body: { value?: unknown; sessionId?: string } | undefined;
}

export class WdaClient {
  private sessionId: string | undefined;

  constructor(
    private readonly baseUrl: string | (() => string | undefined),
    private readonly requestTimeoutMs = 30_000,
  ) {}

  private async raw(method: string, path: string, body?: unknown): Promise<WdaResponse> {
    const url = typeof this.baseUrl === "string" ? this.baseUrl : this.baseUrl();
    if (!url) throw new DeviceActionError(409, "WebDriverAgent is not running");
    let res: Response;
    try {
      res = await fetch(`${url}${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      throw new DeviceActionError(
        502,
        `WebDriverAgent is unreachable: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const text = await res.text();
    let parsed: WdaResponse["body"];
    try {
      parsed = text ? (JSON.parse(text) as WdaResponse["body"]) : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: res.status, body: parsed };
  }

  private static errorOf(res: WdaResponse): { error: string; message: string } | undefined {
    const v = res.body?.value;
    if (v && typeof v === "object" && "error" in v) {
      const e = v as { error?: unknown; message?: unknown };
      return { error: String(e.error), message: String(e.message ?? "") };
    }
    return res.status >= 400 ? { error: `http ${res.status}`, message: "" } : undefined;
  }

  private fail(what: string, res: WdaResponse): never {
    const e = WdaClient.errorOf(res);
    const detail = e
      ? `${e.error} ${e.message}`.trim()
      : `unexpected response body (http ${res.status})`;
    throw new DeviceActionError(502, `WebDriverAgent ${what} failed: ${detail}`);
  }

  async createSession(): Promise<string> {
    const res = await this.raw("POST", "/session", { capabilities: {} });
    const id =
      res.body?.sessionId ?? (res.body?.value as { sessionId?: string } | undefined)?.sessionId;
    if (WdaClient.errorOf(res) || !id) this.fail("session creation", res);
    this.sessionId = id;
    return id as string;
  }

  /** Runs a call against the current session, recreating it once when WDA
   * reports the session is gone. */
  private async inSession(
    what: string,
    method: string,
    path: (sid: string) => string,
    body?: unknown,
  ): Promise<WdaResponse> {
    for (let attempt = 0; ; attempt++) {
      const sid = this.sessionId ?? (await this.createSession());
      const res = await this.raw(method, path(sid), body);
      const err = WdaClient.errorOf(res);
      if (!err) return res;
      if (attempt === 0 && /invalid session id/i.test(`${err.error} ${err.message}`)) {
        this.sessionId = undefined;
        continue;
      }
      this.fail(what, res);
    }
  }

  async screenshot(): Promise<Uint8Array> {
    const res = await this.raw("GET", "/screenshot");
    const value = res.body?.value;
    if (WdaClient.errorOf(res) || typeof value !== "string") this.fail("screenshot", res);
    return new Uint8Array(Buffer.from(value as string, "base64"));
  }

  async windowSize(): Promise<WdaWindowSize> {
    const res = await this.inSession("window size", "GET", (s) => `/session/${s}/window/size`);
    const v = res.body?.value as Partial<WdaWindowSize> | undefined;
    if (typeof v?.width !== "number" || typeof v.height !== "number") this.fail("window size", res);
    return { width: v?.width as number, height: v?.height as number };
  }

  async tap(x: number, y: number): Promise<void> {
    await this.inSession("tap", "POST", (s) => `/session/${s}/wda/tap/0`, { x, y });
  }

  async drag(x1: number, y1: number, x2: number, y2: number, seconds: number): Promise<void> {
    await this.inSession("drag", "POST", (s) => `/session/${s}/wda/dragfromtoforduration`, {
      fromX: x1,
      fromY: y1,
      toX: x2,
      toY: y2,
      duration: seconds,
    });
  }

  async typeText(text: string): Promise<void> {
    await this.inSession("type text", "POST", (s) => `/session/${s}/wda/keys`, {
      value: Array.from(text),
    });
  }

  async pressButton(button: WdaButton): Promise<void> {
    await this.inSession("button press", "POST", (s) => `/session/${s}/wda/pressButton`, {
      name: button,
    });
  }

  /** The side button (`/wda/lock`): locks the screen. */
  async lock(): Promise<void> {
    await this.inSession("lock", "POST", (s) => `/session/${s}/wda/lock`, {});
  }

  async openUrl(url: string): Promise<void> {
    await this.inSession("open url", "POST", (s) => `/session/${s}/url`, { url });
  }
}
