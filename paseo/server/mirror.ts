// Keeps one Paseo agent per Bridge chat: a new chat in Bridge gets its agent in
// the chat's folder, an archived or deleted one has its agent archived. It runs
// while any Paseo client is connected (each holds the `bridge.mirror`
// subscription), through that client's Paseo API.

import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { MirrorStatus } from "../shared/contracts.ts";
import type { Bridge, Project, Summary } from "./bridge.ts";
import { claimed, PROVIDER, runIdOf } from "./provider.ts";

export const LABEL = "bridge.run";

type PaseoApi = PluginHandlerContext["paseo"];

interface Subscriber {
  paseo: PaseoApi;
  push(status: MirrorStatus): Promise<void>;
}

export class Mirror {
  private subscribers = new Set<Subscriber>();
  private status: MirrorStatus = { state: "connecting", sessions: 0, error: "" };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private again = false;
  private unlisten: (() => void) | null = null;

  constructor(private readonly bridge: Bridge) {}

  /** One client's subscription, until `signal` aborts. */
  attach(paseo: PaseoApi, push: Subscriber["push"], signal: AbortSignal): void {
    const sub: Subscriber = { paseo, push };
    this.subscribers.add(sub);
    void push(this.status);
    if (!this.unlisten) {
      this.unlisten = this.bridge.listen((name) => {
        if (name === "runs" || name === "state") this.schedule(1000);
        if (name === "offline") this.set({ state: "offline", error: `Bridge isn't answering at ${this.bridge.url}` });
      });
      this.tick = setInterval(() => this.schedule(0), 60000);
    }
    this.schedule(0);
    signal.addEventListener("abort", () => {
      this.subscribers.delete(sub);
      if (this.subscribers.size) return;
      this.unlisten?.();
      this.unlisten = null;
      if (this.tick) clearInterval(this.tick);
      if (this.timer) clearTimeout(this.timer);
      this.tick = this.timer = null;
    }, { once: true });
  }

  schedule(delay: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pass();
    }, delay);
  }

  private set(next: Partial<MirrorStatus>): void {
    const status = { ...this.status, ...next };
    if (JSON.stringify(status) === JSON.stringify(this.status)) return;
    this.status = status;
    for (const sub of this.subscribers) void sub.push(status).catch(() => undefined);
  }

  private async pass(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    const sub = [...this.subscribers].pop();
    if (!sub) return;
    this.busy = true;
    try {
      const [{ runs }, { projects }] = await Promise.all([
        this.bridge.get<{ runs: Summary[] }>("/api/runs"),
        this.bridge.get<{ projects: Project[] }>("/api/projects"),
      ]);
      const { agents, busy } = await directory(sub.paseo);
      const live = runs.filter((r) => !r.archived && r.workdir);
      const byRun = new Map(runs.map((r) => [r.runId, r]));
      const rootOf = new Map(projects.map((p) => [p.id, p.path]));
      for (const run of [...live].sort((a, b) => a.updatedAt - b.updatedAt)) {
        if (agents.has(run.runId) || claimed.has(run.runId)) continue;
        const workspace = await workspaceOf(sub.paseo, run.workdir, rootOf.get(run.project));
        const agent = await workspace.agents.create({
          config: { provider: `${PROVIDER}/${run.agent || "claude"}`, options: { runId: run.runId } },
          title: titleOf(run),
          labels: { [LABEL]: run.runId },
        });
        // A new agent's opening isn't recorded; a reload replays the chat into its timeline.
        await agent.reload();
      }
      const roots = new Set(projects.map((p) => p.path));
      for (const [runId, agent] of agents) {
        const run = byRun.get(runId);
        if (agent.archived || (run && !run.archived)) continue;
        await sub.paseo.agents.ref(agent.id).archive();
        // A worker's worktree workspace goes with its last agent; Paseo never deletes a worktree it didn't make.
        const left = (busy.get(agent.workspaceId) || 1) - 1;
        busy.set(agent.workspaceId, left);
        if (agent.workspaceId && !left && !roots.has(agent.cwd)) await sub.paseo.workspaces.ref(agent.workspaceId).archive();
      }
      this.set({ state: "connected", sessions: live.length, error: "" });
    } catch (error) {
      this.set({ state: this.bridge.online ? "connected" : "offline", error: String((error as Error).message || error) });
    } finally {
      this.busy = false;
      if (this.again) {
        this.again = false;
        this.schedule(1000);
      }
    }
  }
}

/**
 * The folder's workspace, shared with whatever else runs there. A worker's worktree joins its
 * Bridge project's Paseo project: opened on its own, Paseo makes the folder a project of its own.
 */
async function workspaceOf(paseo: PaseoApi, dir: string, root: string | undefined) {
  if (!root || root === dir) return paseo.workspaces.open(dir);
  const { projectId } = await paseo.workspaces.open(root);
  if (!projectId) return paseo.workspaces.open(dir);
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({ filter: { projectId }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    const found = page.entries.find((w) => w.workspaceDirectory === dir);
    if (found) return paseo.workspaces.ref(found);
    cursor = page.pageInfo.hasMore && page.pageInfo.nextCursor ? page.pageInfo.nextCursor : undefined;
  } while (cursor);
  return paseo.workspaces.create({ source: { kind: "directory", path: dir, projectId } });
}

function titleOf(run: Summary): string {
  const title = run.task?.title || run.who || "Bridge chat";
  return run.kind === "orchestrator" ? `Orchestrator · ${run.project === "default" ? "Default" : run.project}` : title;
}

interface Mirrored {
  id: string;
  archived: boolean;
  workspaceId: string;
  cwd: string;
}

/** Every agent on this provider, archived ones too, by the Bridge chat it shows; and each workspace's live agents. */
async function directory(paseo: PaseoApi): Promise<{ agents: Map<string, Mirrored>; busy: Map<string, number> }> {
  const agents = new Map<string, Mirrored>();
  const busy = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ filter: { includeArchived: true }, includeBackground: true, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of page.entries) {
      const workspaceId = agent.workspaceId || "";
      if (!agent.archivedAt && workspaceId) busy.set(workspaceId, (busy.get(workspaceId) || 0) + 1);
      if (agent.provider !== PROVIDER) continue;
      const runId = agent.labels?.[LABEL] || runIdOf(agent.options);
      if (runId) agents.set(runId, { id: agent.id, archived: !!agent.archivedAt, workspaceId, cwd: agent.cwd });
    }
    cursor = page.pageInfo.hasMore && page.pageInfo.nextCursor ? page.pageInfo.nextCursor : undefined;
  } while (cursor);
  return { agents, busy };
}
