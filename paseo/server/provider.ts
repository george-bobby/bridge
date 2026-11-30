// Bridge as a Paseo provider. Bridge keeps running the agents; a Paseo agent on
// this provider is a window onto one Bridge chat (its `runId`): the transcript as
// timeline items, Bridge's turns as Paseo turns (including the ones Bridge or the
// Mac app started), messages and steers sent through Bridge, Allow/Deny and
// questions answered through it.

import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPermissionRequest,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import type { Bridge, Run } from "./bridge.ts";
import { agentLabel, project, type Projection, type Turn } from "./timeline.ts";

export const PROVIDER = "bridge";

const SUPPORTED = ["prompt.message", "prompt.steer", "session.persistence", "permission"] as const;
const MODELS = ["claude", "codex", "cursor", "devin"].map((id) => ({ id, label: agentLabel(id) }));

type Emit = (event: ProviderEvent) => void;
type Open = Extract<ProviderInput, { type: "session.open" }>;
type Prompt = Extract<ProviderInput, { type: "session.prompt" }>;

interface Session {
  id: string;
  runId: string;
  /** The last Bridge message Paseo holds every row of, from the persistence Paseo keeps. */
  upto: string;
  cwd: string;
  model: string;
  published: Map<string, string>;
  turns: Map<string, Turn["state"]>;
  asks: Map<string, ProviderPermissionRequest>;
  pending: Array<{ clientMessageId: string; text: string }>;
  timer: ReturnType<typeof setTimeout> | null;
  /** The first live catch-up after a resume; a prompt waits for it, so rows stay in order. */
  catchup: Promise<void> | null;
  busy: boolean;
  again: boolean;
}

/** Bridge chats a Paseo session is showing; the mirror never adds a second agent for one. */
export const claimed = new Set<string>();

function field(value: unknown, key: string): string {
  if (!value || typeof value !== "object") return "";
  const v = (value as Record<string, unknown>)[key];
  return typeof v === "string" ? v : "";
}

export const runIdOf = (value: unknown): string => field(value, "runId");

export function createProvider(bridge: Bridge): ProviderRegistration {
  return {
    id: PROVIDER,
    label: "Bridge",
    description: "Bridge's orchestrators and workers, each as a chat",
    icon: "icon.svg",
    docsUrl: "https://github.com/george-bobby/bridge",
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return connection(bridge, negotiateProviderCapabilities(request.capabilities, SUPPORTED));
    },
  };
}

function connection(bridge: Bridge, capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  let running = new Set<string>();
  let closed = false;
  const emit: Emit = (event) => {
    if (!closed) for (const listener of listeners) listener(event);
  };

  // One Bridge stream for every session on this connection.
  const unlisten = bridge.listen((name, data) => {
    const runId = typeof data.runId === "string" ? data.runId : "";
    if (name === "jobs") {
      const next = new Set(Array.isArray(data.running) ? (data.running as string[]) : []);
      for (const s of sessions.values()) if (running.has(s.runId) !== next.has(s.runId)) refresh(s);
      running = next;
    } else if (name === "state") {
      for (const s of sessions.values()) refresh(s);
    } else if (runId && (name === "delta" || name === "message" || name === "run-updated")) {
      for (const s of sessions.values()) if (s.runId === runId) refresh(s);
    }
  });

  function refresh(s: Session, delay = 250): void {
    if (!s.runId || s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      void sync(s);
    }, delay);
  }

  async function sync(s: Session): Promise<void> {
    if (s.busy) {
      s.again = true;
      return;
    }
    s.busy = true;
    try {
      const { run } = await bridge.get<{ run: Run }>(`/api/runs/${encodeURIComponent(s.runId)}`);
      if (sessions.get(s.id) === s) publish(s, project(run), emit, true);
    } catch (error) {
      emit({ type: "session.notice", sessionId: s.id, notice: { id: "bridge-offline", severity: "warning", title: "Can't reach Bridge", description: String((error as Error).message || error) } });
    } finally {
      s.busy = false;
      if (s.again) {
        s.again = false;
        refresh(s);
      }
    }
  }

  async function open(input: Open): Promise<void> {
    const runId = runIdOf(input.persistence?.data) || runIdOf(input.config.providerOptions);
    const s: Session = {
      id: input.sessionId,
      runId,
      upto: field(input.persistence?.data, "upto"),
      cwd: input.config.cwd,
      model: input.config.model || "claude",
      published: new Map(),
      turns: new Map(),
      asks: new Map(),
      pending: [],
      timer: null,
      catchup: null,
      busy: false,
      again: false,
    };
    let view: Projection | null = null;
    if (runId) {
      const { run } = await bridge.get<{ run: Run }>(`/api/runs/${encodeURIComponent(runId)}`);
      view = project(run);
      s.model = lastAgent(run) || s.model;
      claimed.add(runId);
    }
    sessions.set(s.id, s);
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: s.id,
      capabilities,
      restoration: "core",
      ...(runId ? { persistence: persistence(s) } : {}),
      ...(input.config.title ? { title: input.config.title } : {}),
      cwd: s.cwd,
    });
    config(s, emit);
    // Paseo records an opening's rows only while it has none for the agent: the reload the
    // mirror follows every new agent with. An agent it already holds rows for takes the rest
    // live, after `upto`, once Paseo listens (of what arrives sooner it keeps only notices);
    // a new one starts from now.
    const hydrate = !!view && input.history === "replay" && !s.upto;
    if (view && hydrate) publish(s, view, emit);
    else if (view) baseline(s, view, emit, input.persistence ? view.ids.indexOf(s.upto) : view.ids.length - 1);
    emit({ type: "session.ready", requestId: input.requestId, sessionId: s.id });
    if (view && !hydrate) s.catchup = new Promise<void>((done) => setTimeout(done, 500)).then(() => sync(s)).finally(() => (s.catchup = null));
  }

  async function prompt(input: Prompt): Promise<void> {
    const s = sessions.get(input.sessionId);
    const { clientMessageId } = input.prompt;
    const result = (result: Extract<ProviderEvent, { type: "session.prompt_result" }>["result"]) =>
      emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId, result });
    if (!s) return result({ type: "failed", error: { message: "Unknown session" } });
    if (input.prompt.input.type !== "message") return result({ type: "failed", error: { message: "Bridge takes messages only" } });
    const text = input.prompt.input.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim();
    if (!text) return result({ type: "failed", error: { message: "Bridge takes text messages only" } });
    await s.catchup;
    s.pending.push({ clientMessageId, text });
    try {
      if (!s.runId) {
        await start(s, text);
        return result({ type: "completed" });
      }
      const active = [...s.turns].find(([, state]) => state === "running")?.[0];
      const steer = input.prompt.delivery === "steer" && active;
      const out = await bridge.post<{ message?: { id?: string; role?: string }; queued?: boolean; steered?: boolean }>(
        `/api/runs/${encodeURIComponent(s.runId)}/followup`,
        steer ? { text, mode: "steer" } : { text },
      );
      if (steer && out.steered) result({ type: "steer", turnId: active });
      else if (out.message?.role === "assistant" && out.message.id) result({ type: "turn", turnId: out.message.id });
      else result({ type: "completed" });
      refresh(s, 0);
    } catch (error) {
      s.pending = s.pending.filter((p) => p.clientMessageId !== clientMessageId);
      result({ type: "failed", error: { message: String((error as Error).message || error) } });
    }
  }

  /** A Paseo agent opened on Bridge without a chat: its first message starts a Bridge task in its folder. */
  async function start(s: Session, text: string): Promise<void> {
    const place = await checkout(s.cwd);
    const out = await bridge.post<{ taskId: string }>("/api/tasks", {
      repo: place.repo,
      brief: text,
      ...(place.workspace ? { workspace: place.workspace } : {}),
      opts: { agent: s.model },
    });
    s.runId = out.taskId;
    claimed.add(s.runId);
    emit({ type: "session.persistence", sessionId: s.id, persistence: persistence(s) });
    config(s, emit);
    refresh(s, 0);
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        emit({ type: "catalog", requestId: input.requestId, catalog: { models: MODELS, modes: [], defaultModel: "claude" } });
        return;
      case "session.open":
        return open(input).catch((error: unknown) =>
          emit({ type: "request.failed", requestId: input.requestId, error: { message: String((error as Error).message || error) } }),
        );
      case "session.prompt":
        return prompt(input);
      case "session.interrupt": {
        const s = sessions.get(input.sessionId);
        try {
          if (s?.runId) await bridge.post(`/api/runs/${encodeURIComponent(s.runId)}/stop`, {});
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: String((error as Error).message || error) } });
        }
        return;
      }
      case "session.permission": {
        const s = sessions.get(input.sessionId);
        if (!s?.runId) return;
        const { response } = input;
        const answers = response.behavior === "allow" ? response.updatedInput?.answers : undefined;
        await bridge
          .post(`/api/runs/${encodeURIComponent(s.runId)}/answer`, {
            askId: input.permissionId,
            behavior: response.behavior,
            ...(response.behavior === "deny" && response.message ? { message: response.message } : {}),
            ...(answers && typeof answers === "object" ? { answers } : {}),
          })
          .catch((error: unknown) =>
            emit({ type: "session.notice", sessionId: s.id, notice: { id: `answer-${input.permissionId}`, severity: "error", title: "Bridge didn't take the answer", description: String((error as Error).message || error) } }),
          );
        refresh(s, 0);
        return;
      }
      case "session.close": {
        const s = sessions.get(input.sessionId);
        if (s?.timer) clearTimeout(s.timer);
        sessions.delete(input.sessionId);
        if (s?.runId && ![...sessions.values()].some((other) => other.runId === s.runId)) claimed.delete(s.runId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      default:
        if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message: `Bridge doesn't support ${input.type}` } });
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if (input.type === "session.open" && sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
      if ("sessionId" in input && input.type !== "session.open" && !sessions.has(input.sessionId)) throw new Error(`Unknown session: ${input.sessionId}`);
      queueMicrotask(() => void dispatch(input));
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      unlisten();
      for (const s of sessions.values()) if (s.timer) clearTimeout(s.timer);
      for (const s of sessions.values()) claimed.delete(s.runId);
      sessions.clear();
      listeners.clear();
    },
  };
}

function persistence(s: Session) {
  return { version: 1, data: { runId: s.runId, upto: s.upto } };
}

function config(s: Session, emit: Emit): void {
  emit({
    type: "session.config",
    sessionId: s.id,
    config: { model: s.model, models: MODELS, modes: [], thinkingOptions: [], providerOptions: s.runId ? { runId: s.runId } : {} },
  });
}

function lastAgent(run: Run): string {
  for (let i = run.messages.length - 1; i >= 0; i--) {
    const m = run.messages[i];
    if (m.role === "assistant" && m.agent) return m.agent;
  }
  return "";
}

/** Record the rows through message `upto` as held by Paseo, without sending them; a turn still running there is announced. */
function baseline(s: Session, view: Projection, emit: Emit, upto: number): void {
  for (const { item, message } of view.entries) if (message <= upto) s.published.set(item.id, JSON.stringify(item));
  for (const turn of view.turns) {
    if (turn.message > upto) continue;
    s.turns.set(turn.id, turn.state);
    if (turn.state === "running") emit({ type: "session.turn", sessionId: s.id, turnId: turn.id, state: "started" });
  }
}

/**
 * Send what changed since the last call: rows, turn starts and ends, open requests. A replay
 * dates its rows from the transcript; live rows are Paseo's to date as they arrive.
 */
function publish(s: Session, view: Projection, emit: Emit, live = false): void {
  let sent = 0;
  const turnOf = (id: string) => id.split(":")[0];
  const known = new Set(view.turns.map((t) => t.id));
  const startTurn = (id: string) => {
    if (s.turns.has(id)) return;
    s.turns.set(id, "running");
    emit({ type: "session.turn", sessionId: s.id, turnId: id, state: "started" });
  };
  for (const { item, at } of view.entries) {
    const hash = JSON.stringify(item);
    if (s.published.get(item.id) === hash) continue;
    const turn = turnOf(item.id);
    if (known.has(turn)) startTurn(turn);
    const fresh = !s.published.has(item.id);
    s.published.set(item.id, hash);
    let out = item;
    if (fresh && item.type === "user_message") {
      const i = s.pending.findIndex((p) => p.text === item.text);
      if (i >= 0) {
        out = { ...item, clientMessageId: s.pending[i].clientMessageId };
        s.pending.splice(i, 1);
      }
    }
    emit({ type: "timeline.item", sessionId: s.id, item: out, ...(live ? {} : { timestamp: at }) });
    sent++;
  }
  // Ahead of the turn ends: Paseo saves an agent's persistence when one of its turns finishes.
  const upto = view.settled >= 0 ? view.ids[view.settled] : "";
  if (sent && upto !== s.upto) {
    s.upto = upto;
    emit({ type: "session.persistence", sessionId: s.id, persistence: persistence(s) });
  }
  for (const turn of view.turns) {
    startTurn(turn.id);
    if (turn.state === "running" || s.turns.get(turn.id) === turn.state) continue;
    s.turns.set(turn.id, turn.state);
    emit({
      type: "session.turn",
      sessionId: s.id,
      turnId: turn.id,
      state: turn.state,
      ...(turn.error ? { error: { message: turn.error } } : {}),
      ...(turn.state === "completed" ? { metrics: turn.metrics } : {}),
    });
  }
  asks(s, view, emit);
}

function asks(s: Session, view: Projection, emit: Emit): void {
  const open = new Map(view.asks.map((a) => [a.id, a]));
  for (const [id, ask] of open) if (!s.asks.has(id)) emit({ type: "session.permission", sessionId: s.id, request: ask });
  for (const id of s.asks.keys()) if (!open.has(id)) emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: id });
  s.asks = open;
}

/** Where a new Bridge task runs: this folder's repo, in this very checkout. */
async function checkout(cwd: string): Promise<{ repo: string; workspace: string }> {
  try {
    const { stdout } = await execCommand("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { timeout: 5000 });
    const [common, top] = String(stdout).trim().split("\n");
    const repo = common.replace(/\/\.git\/?$/, "");
    return { repo, workspace: top === repo ? "local" : top };
  } catch {
    return { repo: cwd, workspace: "" };
  }
}
