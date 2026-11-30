// A Bridge chat as Paseo timeline items, turns and open permission requests.
// Pure: the provider diffs what this returns against what it already published.

import type {
  ProviderMetric,
  ProviderPermissionRequest,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { Ask, Message, Run, Step } from "./bridge.ts";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface Entry {
  item: ProviderTimelineItem;
  at: string;
  /** Index of the Bridge message it comes from. */
  message: number;
}

export interface Turn {
  id: string;
  message: number;
  state: "running" | "completed" | "failed" | "canceled";
  error?: string;
  metrics: ProviderMetric[];
}

export interface Projection {
  entries: Entry[];
  turns: Turn[];
  asks: ProviderPermissionRequest[];
  /** Message ids in order. */
  ids: string[];
  /** The last message that, like every one before it, won't change any more (-1: none). */
  settled: number;
}

const AGENTS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", devin: "Devin" };

export function agentLabel(id: string | undefined): string {
  return AGENTS[id || "claude"] || id || "Claude";
}

export function project(run: Run): Projection {
  const out: Projection = { entries: [], turns: [], asks: [], ids: [], settled: -1 };
  let open = false;
  (run.messages || []).forEach((m, message) => {
    out.ids.push(m.id);
    open ||= m.state === "running";
    if (!open) out.settled = message;
    const at = new Date((m.ts || 0) * 1000).toISOString();
    const push = (item: ProviderTimelineItem) => out.entries.push({ item, at, message });
    if (m.role === "assistant") {
      const first = out.entries.length;
      assistant(m, message, push, out);
      // A finished turn's last row carries its end, so a replayed turn keeps its length.
      if (m.state !== "running" && m.durationMs && out.entries.length > first) {
        out.entries[out.entries.length - 1].at = new Date((m.ts || 0) * 1000 + m.durationMs).toISOString();
      }
      return;
    }
    const text = String(m.text || "").trim();
    if (!text) return;
    if (m.role === "user") push({ type: "user_message", id: m.id, messageId: m.id, text });
    else if (m.role === "slack") push({ type: "user_message", id: m.id, messageId: m.id, text: m.who || m.author ? `${m.who || m.author}: ${text}` : text });
    else push({ type: "notification", id: m.id, level: m.role === "event" && /\*\*(blocked|failed|worker-gone)\*\*/.test(text) ? "warning" : "info", message: text });
  });
  return out;
}

function assistant(m: Message, message: number, push: (item: ProviderTimelineItem) => void, out: Projection): void {
  const running = m.state === "running";
  const steps = m.steps || [];
  let spoke = false;
  steps.forEach((step, i) => {
    const id = `${m.id}:${i}`;
    if (step.kind === "text" && step.text) {
      spoke = true;
      push({ type: "assistant_message", id, messageId: id, text: step.text });
    } else if (step.kind === "thinking" && step.text) {
      push({ type: "reasoning", id, text: step.text });
    } else if (step.kind === "steer" && step.text) {
      push({ type: "user_message", id, messageId: id, text: step.text });
    } else if (step.kind === "tool") {
      push(tool(step, id, running, m.state === "stopped"));
      if (step.ask && step.ask.state === "pending") out.asks.push(permission(step.ask, step));
    }
  });
  if (!spoke && m.text && m.state !== "error") push({ type: "assistant_message", id: `${m.id}:text`, messageId: `${m.id}:text`, text: m.text });
  if (m.state === "error" && m.text) push({ type: "error", id: `${m.id}:error`, message: m.text });
  out.turns.push({
    id: m.id,
    message,
    state: running ? "running" : m.state === "stopped" ? "canceled" : m.state === "error" ? "failed" : "completed",
    ...(m.state === "error" ? { error: m.text || "The turn failed" } : {}),
    metrics: metrics(m),
  });
}

function metrics(m: Message): ProviderMetric[] {
  const out: ProviderMetric[] = [{ label: "Agent", value: [agentLabel(m.agent), m.model].filter(Boolean).join(" · ") }];
  if (m.cost) out.push({ label: "Cost", value: `$${m.cost.toFixed(2)}` });
  if (m.durationMs) out.push({ label: "Time", value: duration(m.durationMs) });
  return out;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function input(step: Step): Record<string, JsonValue> {
  try {
    const value = JSON.parse(step.raw || "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : {};
  } catch {
    return {};
  }
}

const str = (v: JsonValue | undefined): string => (typeof v === "string" ? v : "");

function tool(step: Step, id: string, running: boolean, stopped: boolean): ProviderTimelineItem {
  const args = input(step);
  const name = step.name || "Tool";
  if (Array.isArray(args.todos)) {
    return {
      type: "todo",
      id,
      items: args.todos.flatMap((t) => {
        if (!t || typeof t !== "object" || Array.isArray(t)) return [];
        const status = str(t.status);
        return [{
          text: str(t.content) || str(t.title) || str(t.text),
          completed: status === "completed",
          ...(status === "pending" || status === "in_progress" || status === "completed" ? { status } : {}),
        }];
      }),
    };
  }
  const base = { type: "tool_call" as const, id, callId: step.id ? `${id.split(":")[0]}:${step.id}` : id, name, detail: detail(step, args) };
  if (step.ok === false) return { ...base, status: "failed", error: step.result || "Failed" };
  if (step.ok === undefined && running) return { ...base, status: "running", error: null };
  return { ...base, status: step.ok === undefined && stopped ? "canceled" : "completed", error: null };
}

export function detail(step: Step, args: Record<string, JsonValue>): ProviderToolCallDetail {
  const result = step.result || "";
  const file = str(args.file_path) || str(args.path) || str(args.notebook_path);
  const name = (step.name || "").toLowerCase();
  if (str(args.command) || name === "bash" || name === "shell") {
    return { type: "shell", command: str(args.command) || step.detail || "", ...(result ? { output: result } : {}) };
  }
  if (file && (str(args.old_string) || str(args.new_string))) {
    return { type: "edit", filePath: file, oldString: str(args.old_string), newString: str(args.new_string) };
  }
  if (file && str(args.content)) return { type: "write", filePath: file, content: str(args.content) };
  if (file && name === "read") return { type: "read", filePath: file };
  if (str(args.pattern) && (name === "grep" || name === "glob")) {
    return { type: "search", query: str(args.pattern), toolName: name, ...(result ? { content: result } : {}) };
  }
  if (str(args.query) && name === "websearch") return { type: "search", query: str(args.query), toolName: "web_search", ...(result ? { content: result } : {}) };
  if (str(args.url)) return { type: "fetch", url: str(args.url), ...(str(args.prompt) ? { prompt: str(args.prompt) } : {}), ...(result ? { result } : {}) };
  if (name === "agent" || name === "task") {
    return { type: "sub_agent", subAgentType: str(args.subagent_type) || undefined, description: str(args.description) || step.detail || "", log: result };
  }
  if (name === "exitplanmode" && str(args.plan)) return { type: "plan", text: str(args.plan) };
  return { type: "plain_text", label: step.detail || name, ...(result ? { text: result } : {}), icon: "wrench" };
}

function permission(ask: Ask, step: Step): ProviderPermissionRequest {
  if (ask.tool === "AskUserQuestion") {
    return {
      id: ask.id,
      name: ask.tool,
      kind: "question",
      title: "Question",
      input: { questions: (ask.questions || []) as JsonValue },
    };
  }
  if (ask.tool === "ExitPlanMode") {
    return { id: ask.id, name: ask.tool, kind: "plan", title: "Plan", detail: { type: "plan", text: ask.plan || "" } };
  }
  return {
    id: ask.id,
    name: ask.tool,
    kind: "tool",
    title: ask.display || ask.tool,
    ...(ask.description ? { description: ask.description } : {}),
    detail: detail(step, input(step)),
  };
}
