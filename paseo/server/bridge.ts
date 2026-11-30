// Bridge's HTTP API on this Mac, and one shared stream of its events.

export interface Step {
  kind: string;
  text?: string;
  name?: string;
  detail?: string;
  raw?: string;
  result?: string;
  ok?: boolean;
  id?: string;
  streaming?: boolean;
  state?: string;
  ask?: Ask;
}

export interface Ask {
  id: string;
  tool: string;
  display?: string;
  detail?: string;
  description?: string;
  questions?: Array<{ question?: string; header?: string; options?: Array<{ label?: string; description?: string }>; multiSelect?: boolean }> | null;
  plan?: string;
  raw?: string;
  state: string;
}

export interface Message {
  id: string;
  ts: number;
  role: string;
  text: string;
  kind?: string;
  label?: string;
  state?: string;
  agent?: string;
  model?: string;
  steps?: Step[];
  cost?: number;
  durationMs?: number;
  who?: string;
  author?: string;
}

export interface Run {
  runId: string;
  kind?: string;
  who?: string;
  messages: Message[];
}

export interface Summary {
  runId: string;
  kind: string;
  who: string;
  workdir: string;
  project: string;
  archived: boolean;
  agent: string;
  live: boolean;
  createdAt: number;
  updatedAt: number;
  task?: { title?: string } | null;
}

export interface Project {
  id: string;
  name: string;
  path: string;
}

type Listener = (name: string, data: Record<string, unknown>) => void;

export class Bridge {
  private base = "";
  private listeners = new Set<Listener>();
  private stream: AbortController | null = null;
  private connected = false;
  private onState = new Set<(connected: boolean) => void>();

  get url(): string {
    return this.base;
  }

  get online(): boolean {
    return this.connected;
  }

  setUrl(url: string): void {
    if (url === this.base) return;
    this.base = url;
    if (this.stream) {
      this.stop();
      this.start();
    }
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "GET" });
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    if (!this.base) throw new Error("Bridge's address isn't set");
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 30000);
    const res = await fetch(this.base + path, { ...init, signal: timeout.signal }).finally(() => clearTimeout(timer));
    const out = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
    if (!res.ok || out.ok === false) throw new Error(out.error || `Bridge answered ${res.status}`);
    return out;
  }

  /** Bridge's SSE events, while anything listens. */
  listen(listener: Listener): () => void {
    this.listeners.add(listener);
    if (!this.stream) this.start();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stop();
    };
  }

  watchConnection(listener: (connected: boolean) => void): () => void {
    this.onState.add(listener);
    return () => this.onState.delete(listener);
  }

  private setConnected(connected: boolean): void {
    if (connected === this.connected) return;
    this.connected = connected;
    for (const listener of this.onState) listener(connected);
  }

  private start(): void {
    const controller = new AbortController();
    this.stream = controller;
    void this.loop(controller.signal);
  }

  private stop(): void {
    this.stream?.abort();
    this.stream = null;
    this.setConnected(false);
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let wait = 1000;
    while (!signal.aborted) {
      try {
        const res = await fetch(`${this.base}/api/events`, { signal });
        if (!res.ok || !res.body) throw new Error(`Bridge answered ${res.status}`);
        this.setConnected(true);
        wait = 1000;
        await this.read(res.body, signal);
      } catch {
        // Offline or restarting: try again, backing off to 15s.
      }
      if (signal.aborted) return;
      this.setConnected(false);
      this.emit("offline", {});
      await sleep(wait, signal);
      wait = Math.min(wait * 2, 15000);
    }
  }

  private async read(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = body.getReader();
    signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        this.frame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf("\n\n");
      }
    }
  }

  private frame(frame: string): void {
    let name = "message";
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    try {
      this.emit(name, JSON.parse(data.join("\n")) as Record<string, unknown>);
    } catch {
      // A frame that isn't JSON carries nothing for us.
    }
  }

  private emit(name: string, data: Record<string, unknown>): void {
    for (const listener of this.listeners) listener(name, data);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
