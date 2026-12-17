import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition } from "./agents.js";
import { toOpencodeTools } from "./agents.js";
import { parseModel, type Config } from "./config.js";
import type {
  MessageWithParts,
  OpencodeClient,
  OpencodeEvent,
  PromptBody,
  SessionInfo,
  SessionStatus,
} from "./opencode/client.js";
import { structuredReply } from "./opencode/structured.js";
import { restrictV2Rules } from "./opencode/v2.js";
import {
  buildRuleset,
  loadClaudePermissions,
  type PermissionMode,
  type PermissionRule,
} from "./permissions.js";
import {
  createWorktree,
  finalizeWorktree,
  type Worktree,
  type WorktreeOutcome,
} from "./worktree.js";

/** Longest provider backoff to sit through before failing the run instead. */
const MAX_RETRY_BACKOFF_MS = 2 * 60_000;

export type JobStatus = "running" | "completed" | "failed" | "stopped" | "max_turns";

export interface PermissionRequest {
  id: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
}

export type PermissionReply = { reply: "once" | "always" | "reject"; message?: string };

/** Bridges opencode to the MCP client: permission prompts and progress lines. */
export interface Host {
  askPermission(job: Job, request: PermissionRequest): Promise<PermissionReply>;
}

export interface Usage {
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  agentId: string;
  status: JobStatus;
  text: string;
  structured?: unknown;
  error?: string;
  turns: number;
  usage: Usage;
  model: string;
  durationMs: number;
  worktree?: WorktreeOutcome;
  fullOutputPath?: string;
}

export interface StartOptions {
  description: string;
  prompt: string;
  cwd: string;
  definition?: AgentDefinition;
  /** opencode agent (`general`, `explore`, `build`, `plan`, or a user-defined one). */
  opencodeAgent?: string;
  model?: string;
  permissionMode?: PermissionMode;
  isolation?: "worktree";
  tools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  effort?: string;
  schema?: Record<string, unknown>;
}

/** Tools subagents never get, matching native behaviour (no nested agents, no user questions). */
const ALWAYS_DISABLED = ["task", "question"];

/** Error for an agent adopted from disk whose last run never finished (the server restarted). */
const INTERRUPTED =
  'interrupted: the MCP server restarted while this agent was running. Continue it with send_message (e.g. "continue").';

/**
 * Errors that mean the model cannot be reached as configured: V1 reports an unknown model only
 * in the message text, V2 types it (no route to the model or provider, auth, no Go access).
 */
const SETUP_ERRORS = new Set(["provider.no-route", "provider.auth", "provider.go-access"]);

function describeError(err: { name?: string; data?: { message?: string } }): string {
  const message = err.data?.message ?? err.name ?? "unknown error";
  return SETUP_ERRORS.has(err.name ?? "") || /model not found/i.test(message)
    ? `${message.split("\n")[0]} Check the model name (\`opencode models\` lists them) and that its provider is logged in (\`opencode auth login\`).`
    : message;
}

export class Job {
  readonly id: string;
  status: JobStatus = "running";
  turns = 0;
  readonly startedAt = Date.now();
  finishedAt?: number;
  result?: RunResult;
  /** Progress sink of whichever MCP call is currently waiting on this job. */
  onProgress?: (message: string) => void;

  /** Server-side creation time floor for messages that belong to the current run. */
  promptedAt = 0;
  /** Session usage totals before the current run; usage is reported as the delta. */
  usageBase: Usage = emptyUsage();
  maxTurns?: number;
  hitMaxTurns = false;
  stopped = false;
  lastError?: string;
  validateOutput?: (text: string) => unknown;
  /** Re-asks sent in the current run after an answer that did not fit output_schema. */
  schemaReasks = 0;
  readonly seenParts = new Set<string>();
  private settle!: (r: RunResult) => void;
  done!: Promise<RunResult>;

  constructor(
    id: string,
    readonly description: string,
    public directory: string,
    readonly model: string,
    readonly permissionMode: PermissionMode,
    readonly prompt: Omit<PromptBody, "parts">,
    readonly ruleset: ReturnType<typeof buildRuleset>,
    public worktree?: Worktree,
    readonly repoCwd?: string,
  ) {
    this.id = id;
    this.reset();
  }

  reset(): void {
    this.status = "running";
    this.turns = 0;
    this.hitMaxTurns = false;
    this.stopped = false;
    this.lastError = undefined;
    this.schemaReasks = 0;
    this.finishedAt = undefined;
    this.done = new Promise((resolve) => (this.settle = resolve));
  }

  finish(result: RunResult): void {
    this.status = result.status;
    this.result = result;
    this.finishedAt = Date.now();
    this.settle(result);
  }
}

export class Runner {
  private readonly jobs = new Map<string, Job>();
  /** Session id (including opencode child sessions) → owning job. */
  private readonly owners = new Map<string, Job>();
  private readonly handledPermissions = new Set<string>();
  private readonly finalizing = new Set<string>();
  private poller?: NodeJS.Timeout;

  constructor(
    private readonly config: Config,
    private readonly client: () => Promise<OpencodeClient>,
    private readonly host: Host,
  ) {}

  list(): Job[] {
    return [...this.jobs.values()];
  }

  private running(): number {
    return this.list().filter((j) => j.status === "running").length;
  }

  async start(opts: StartOptions): Promise<Job> {
    if (this.running() >= this.config.maxConcurrent) {
      throw new Error(`too many running agents (maxConcurrent=${this.config.maxConcurrent})`);
    }
    const oc = await this.client();
    const def = opts.definition;
    const maxTurns = opts.maxTurns ?? def?.maxTurns;
    requireTurnCap(oc, maxTurns);
    const validateOutput =
      oc.apiVersion === 2 && opts.schema ? structuredReply(opts.schema) : undefined;
    const tools = opts.tools ?? def?.tools;
    const isolation = opts.isolation ?? def?.isolation;
    const mode = opts.permissionMode ?? def?.permissionMode ?? this.config.defaultPermissionMode;
    const model = opts.model ?? def?.model ?? this.config.defaultModel;

    const worktree = isolation
      ? await createWorktree(opts.cwd, `agent-${randomBytes(4).toString("hex")}`)
      : undefined;
    const directory = worktree?.cwd ?? opts.cwd;

    let ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(worktree?.repoRoot ?? opts.cwd),
      isolated: Boolean(worktree),
      disallowedTools: await this.deniedPermissions(oc, directory, {
        allow: oc.apiVersion === 2 ? undefined : tools,
        deny: [...(def?.disallowedTools ?? []), ...(opts.disallowedTools ?? [])],
      }),
    });

    if (oc.apiVersion === 2) {
      // V2 offers more capable administrative/background tools. Don't grant them merely
      // because the V1 default covered ordinary tools, and keep plan mode read-only.
      if (mode === "plan") {
        ruleset = [
          { permission: "*", pattern: "*", action: "deny" },
          ...["read", "glob", "grep", "webfetch", "websearch"].map(
            (permission): PermissionRule => ({ permission, pattern: "*", action: "allow" }),
          ),
          ...ruleset.filter((rule) => rule.action !== "allow"),
        ];
      }
      if (tools?.length) {
        const allowed = toOpencodeTools(tools)
          .map(permissionOf)
          .map((id) => (id === "shell" ? "bash" : id));
        ruleset = restrictV2Rules(ruleset, allowed);
      }
      ruleset.push(
        ...[
          "automation*",
          "machine*",
          "opencode*",
          "subagent*",
          "codemode*",
          "question",
          "interrupt",
          "cancel",
        ].map((permission): PermissionRule => ({ permission, pattern: "*", action: "deny" })),
      );
    }

    const system = [
      def?.prompt,
      worktree &&
        `You are working in an isolated git worktree at ${worktree.path} (branch ${worktree.branch}, ` +
          `based on ${worktree.baseRef}). Stay inside it. Commit your work there when it is complete.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const prompt: Omit<PromptBody, "parts"> = {
      model: parseModel(model),
      agent: opts.opencodeAgent ?? "general",
      ...(system && { system }),
      ...((opts.effort ?? def?.effort) && { variant: opts.effort ?? def?.effort }),
      ...(opts.schema && {
        format: { type: "json_schema" as const, schema: opts.schema, retryCount: 2 },
      }),
    };
    const session = await oc
      .createSession(
        directory,
        {
          title: opts.description,
          permission: ruleset,
        },
        prompt,
      )
      .catch(async (error: unknown) => {
        if (worktree) await finalizeWorktree(worktree).catch(() => undefined);
        throw error;
      });
    const job = new Job(
      session.id,
      opts.description,
      directory,
      model,
      mode,
      prompt,
      ruleset,
      worktree,
      opts.cwd,
    );
    job.maxTurns = maxTurns;
    job.validateOutput = validateOutput;
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    await this.send(job, opts.prompt);
    return job;
  }

  /**
   * Returns the job for an agent id, loading it from its opencode session when it belongs to an
   * earlier MCP process. Adopted sessions are not running here, so their state is derived from
   * their stored messages. Throws when opencode has no such session.
   */
  async adopt(agentId: string): Promise<Job> {
    const known = this.jobs.get(agentId);
    if (known) return known;
    const oc = await this.client();
    let session: SessionInfo;
    try {
      session = await oc.getSession(agentId);
    } catch {
      throw new Error(`unknown agent ${agentId}`);
    }
    const mode = this.config.defaultPermissionMode;
    const ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(session.directory),
      isolated: false,
      disallowedTools: ALWAYS_DISABLED,
    });
    const job = new Job(
      session.id,
      session.title,
      session.directory,
      this.config.defaultModel,
      mode,
      {
        model: parseModel(this.config.defaultModel),
        agent: "general",
        // V2 already persists the full system/schema instructions in the session.
        // Re-sending just the schema here would replace the combined entry. Adopt
        // the validator below without rewriting the instructions on resume.
        ...(oc.apiVersion === 1 &&
          session.outputSchema && {
            format: { type: "json_schema", schema: session.outputSchema },
          }),
      },
      ruleset,
    );
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    if (session.outputSchema) job.validateOutput = structuredReply(session.outputSchema);
    // Settling a stored answer must not start a new model call; resume resets this.
    job.schemaReasks = SCHEMA_REASKS;
    await this.settleAdopted(oc, job);
    return job;
  }

  /**
   * Finishes an adopted job from its stored messages: a final assistant message that completed
   * normally goes through the normal completion path, anything else (unfinished or unanswered)
   * finished as stopped with an interruption error, since the server running it is gone.
   */
  private async settleAdopted(oc: OpencodeClient, job: Job): Promise<void> {
    const messages = await oc.recentMessages(job.directory, job.id).catch(() => []);
    const last = messages.at(-1);
    // OpenCode 2 closes a step cut off by its server shutting down with an abort error;
    // that run did not finish either.
    const completed =
      last?.info.role === "assistant" &&
      last.info.error?.name !== "MessageAbortedError" &&
      Boolean(last.info.time?.completed || last.info.error);
    if (!completed) job.stopped = true;
    await this.complete(job, completed ? undefined : INTERRUPTED, messages);
  }

  /** Resumes an agent with a new message, keeping its full history (SendMessage parity). */
  async resume(agentId: string, message: string, maxTurns?: number): Promise<Job> {
    if (maxTurns !== undefined) requireTurnCap(await this.client(), maxTurns);
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      throw new Error(`agent ${agentId} is still running; wait for it or stop it first`);
    }
    if (job.worktree && !job.result?.worktree?.kept) {
      // The worktree was cleaned up because it had no changes; give the agent a fresh one.
      job.worktree = await createWorktree(
        job.repoCwd ?? job.worktree.repoRoot,
        job.worktree.path.split("/").pop()!,
      );
      job.directory = job.worktree.cwd;
    }
    job.reset();
    job.maxTurns = maxTurns ?? job.maxTurns;
    await this.send(job, message);
    return job;
  }

  private async send(job: Job, text: string): Promise<void> {
    const oc = await this.client();
    job.usageBase = sessionUsage(await oc.getSession(job.id));
    job.promptedAt = Date.now() - 1_000;
    this.ensurePoller();
    try {
      await oc.promptAsync(job.directory, job.id, {
        ...job.prompt,
        parts: [
          { type: "text", text: job.validateOutput ? `${text}\n\n${SCHEMA_REMINDER}` : text },
        ],
      });
      if (oc.apiVersion === 2) this.maybeComplete(job.id);
    } catch (err) {
      await this.complete(job, (err as Error).message);
    }
  }

  async stop(agentId: string): Promise<Job> {
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      job.stopped = true;
      await (await this.client()).abort(job.directory, job.id);
      await this.complete(job);
    }
    return job;
  }

  /**
   * Turns Claude-style tool allow/deny lists into opencode permissions to deny outright.
   * opencode hides a tool whose permission is denied for every pattern. (The per-prompt
   * `tools` map is not used: it is deprecated and replaces the session's permission rules
   * instead of merging, see opencode#35647 and #17607.)
   */
  private async deniedPermissions(
    oc: OpencodeClient,
    directory: string,
    lists: { allow?: string[]; deny: string[] },
  ): Promise<string[]> {
    const denied = new Set([...toOpencodeTools(lists.deny), ...ALWAYS_DISABLED].map(permissionOf));
    if (lists.allow?.length) {
      const allowed = new Set(toOpencodeTools(lists.allow).map(permissionOf));
      for (const id of await oc.toolIds(directory)) {
        const perm = permissionOf(id);
        if (!allowed.has(perm)) denied.add(perm);
      }
    }
    return [...denied];
  }

  // ---- event handling -------------------------------------------------------------------

  handleEvent(event: OpencodeEvent): void {
    const props = event.properties;
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        const info = props.info as { id?: string; parentID?: string } | undefined;
        const parent = info?.parentID && this.owners.get(info.parentID);
        if (info?.id && parent) this.owners.set(info.id, parent);
        return;
      }
      case "permission.asked":
        void this.handlePermission(props as unknown as PermissionRequest & { sessionID: string });
        return;
      case "message.part.updated":
        this.handlePart(props as { sessionID: string; part: MessageWithParts["parts"][number] });
        return;
      case "session.error": {
        const job = this.owners.get(props.sessionID as string);
        const err = props.error as { name?: string; data?: { message?: string } } | undefined;
        if (job && job.id === props.sessionID && err && err.name !== "MessageAbortedError") {
          job.lastError = describeError(err);
          this.maybeComplete(job.id);
        }
        return;
      }
      case "session.idle":
        this.maybeComplete(props.sessionID as string);
        return;
      case "session.status": {
        const status = props.status as SessionStatus | undefined;
        if (status?.type === "idle") this.maybeComplete(props.sessionID as string);
        if (status?.type === "retry") this.handleRetry(props.sessionID as string, status);
        return;
      }
    }
  }

  /** Called after the event stream (re)connects: pick up prompts and completions we missed. */
  async resync(): Promise<void> {
    for (const job of this.list()) {
      if (job.status !== "running") continue;
      this.maybeComplete(job.id);
      const oc = await this.client().catch(() => undefined);
      if (oc?.apiVersion === 2) {
        const pending = await oc.pendingPermissions(job.id).catch(() => []);
        for (const event of pending) this.handleEvent(event);
      }
    }
  }

  private handlePart(props: { sessionID: string; part: MessageWithParts["parts"][number] }): void {
    const job = this.owners.get(props.sessionID);
    if (!job || job.status !== "running") return;
    const part = props.part;
    if (part.type === "step-finish" && props.sessionID === job.id) {
      if (job.seenParts.has(part.id)) return;
      job.seenParts.add(part.id);
      job.turns++;
      if (job.maxTurns && job.turns >= job.maxTurns && !job.hitMaxTurns) {
        job.hitMaxTurns = true;
        void this.client()
          .then((oc) => oc.abort(job.directory, job.id))
          .catch(() => undefined);
      }
      return;
    }
    if (part.type === "tool" && part.state) {
      const key = `${part.id}:${part.state.status}`;
      if (job.seenParts.has(key)) return;
      if (part.state.status !== "running" && part.state.status !== "error") return;
      job.seenParts.add(key);
      const detail = part.state.title || summarizeInput(part.state.input);
      job.onProgress?.(
        `${part.tool}${detail ? `: ${detail}` : ""}${part.state.status === "error" ? " (failed)" : ""}`,
      );
    }
  }

  private async handlePermission(req: PermissionRequest & { sessionID: string }): Promise<void> {
    const job = this.owners.get(req.sessionID);
    if (!job || this.handledPermissions.has(req.id)) return;
    this.handledPermissions.add(req.id);
    let reply: PermissionReply;
    try {
      reply = await this.host.askPermission(job, req);
    } catch (err) {
      reply = {
        reply: "reject",
        message: `Permission prompt unavailable: ${(err as Error).message}`,
      };
    }
    try {
      await (
        await this.client()
      ).replyPermission(job.directory, req.id, reply.reply, reply.message, req.sessionID);
    } catch {
      // The request may already be gone (session aborted); nothing to do.
    }
  }

  private ensurePoller(): void {
    if (this.poller) return;
    // Safety net for missed idle events: SSE can drop between reconnects.
    this.poller = setInterval(() => {
      const running = this.list().filter((j) => j.status === "running");
      if (!running.length) {
        clearInterval(this.poller);
        this.poller = undefined;
        return;
      }
      for (const job of running) this.maybeComplete(job.id);
    }, 15_000);
    this.poller.unref();
  }

  private maybeComplete(sessionID: string): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || this.finalizing.has(job.id)) return;
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        const busy = (await oc.status(job.directory))[job.id];
        if (busy?.type === "retry") {
          this.finalizing.delete(job.id);
          this.handleRetry(job.id, busy);
          return;
        }
        if (busy && busy.type !== "idle") return;
        const messages = await this.runMessages(oc, job);
        const last = messages.at(-1);
        const settled =
          last?.info.role === "assistant" && (last.info.time?.completed || last.info.error);
        // opencode reports errors raised before the model answers (unknown model, provider not
        // logged in) only as session.error and then goes idle without an assistant message.
        if (!settled && !job.stopped && !job.lastError) return;
        await this.complete(job, undefined, messages);
      } catch {
        // Retry on the next idle event or poll.
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  /**
   * opencode retries provider errors on its own, silently and for as long as the provider
   * asks. Short backoffs are reported as progress; errors that need the user (an exhausted
   * subscription limit) or a long backoff fail the run so the caller can fall back.
   */
  private handleRetry(sessionID: string, status: Extract<SessionStatus, { type: "retry" }>): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || job.stopped || this.finalizing.has(job.id)) return;
    const message = status.message ?? "provider error";
    const backoff = (status.next ?? 0) - Date.now();
    if (!status.action?.reason && backoff <= MAX_RETRY_BACKOFF_MS) {
      job.onProgress?.(
        `retrying after a provider error (attempt ${status.attempt ?? 1}): ${message}`,
      );
      return;
    }
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        await oc.abort(job.directory, job.id).catch(() => undefined);
        await this.complete(
          job,
          `The model provider is unavailable: ${message}. Retry later or use a native subagent.`,
        );
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  private async runMessages(oc: OpencodeClient, job: Job): Promise<MessageWithParts[]> {
    const recent = await oc.recentMessages(job.directory, job.id);
    return recent.filter((m) => (m.info.time?.created ?? 0) >= job.promptedAt);
  }

  private async complete(job: Job, failure?: string, messages?: MessageWithParts[]): Promise<void> {
    if (job.status !== "running") return;
    const oc = await this.client();
    messages ??= await this.runMessages(oc, job).catch(() => []);
    const assistant = messages.filter((m) => m.info.role === "assistant");
    const total = await oc
      .getSession(job.id)
      .then(sessionUsage)
      .catch(() => job.usageBase);
    const usage = Object.fromEntries(
      Object.entries(total).map(([k, v]) => [k, v - job.usageBase[k as keyof Usage]]),
    ) as unknown as Usage;
    let text = "";
    for (const m of assistant.toReversed()) {
      text = m.parts
        .filter((p) => p.type === "text" && !p.synthetic && p.text)
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) break;
    }
    const last = assistant.at(-1)?.info;
    let structured = assistant.toReversed().find((m) => m.info.structured !== undefined)
      ?.info.structured;
    const aborted = last?.error?.name === "MessageAbortedError";
    let errorText =
      failure ?? (aborted || !last?.error ? undefined : describeError(last.error)) ?? job.lastError;

    let invalidOutput = false;
    if (job.validateOutput && !job.stopped && !job.hitMaxTurns && !errorText) {
      try {
        structured = job.validateOutput(text);
      } catch (error) {
        errorText = (error as Error).message;
        invalidOutput = true;
      }
    }

    if (invalidOutput && job.schemaReasks < SCHEMA_REASKS) {
      // Same session, so the model keeps its context; the run's usage and messages carry on.
      job.schemaReasks++;
      job.onProgress?.(`answer did not fit output_schema, asking again: ${errorText}`);
      try {
        await oc.promptAsync(job.directory, job.id, {
          ...job.prompt,
          parts: [
            {
              type: "text",
              text: `Your last answer was rejected: ${errorText}. Reply again with only the JSON value matching the output schema in your instructions, with no other text.`,
            },
          ],
        });
        return;
      } catch (error) {
        errorText = `${errorText}; re-asking failed: ${(error as Error).message}`;
      }
    }

    const status: JobStatus = job.stopped
      ? "stopped"
      : job.hitMaxTurns
        ? "max_turns"
        : invalidOutput || (errorText && (!text || oc.apiVersion === 2))
          ? "failed"
          : "completed";

    let worktree: WorktreeOutcome | undefined;
    if (job.worktree) {
      worktree = await finalizeWorktree(job.worktree).catch(() => undefined);
    }

    let fullOutputPath: string | undefined;
    if (text.length > this.config.maxResultChars) {
      const dir = join(tmpdir(), "opencode-subagent-mcp");
      await mkdir(dir, { recursive: true });
      fullOutputPath = join(dir, `${job.id}-${Date.now()}.md`);
      await writeFile(fullOutputPath, text);
      text = `${text.slice(0, this.config.maxResultChars)}\n\n[truncated; full output: ${fullOutputPath}]`;
    }

    job.finish({
      agentId: job.id,
      status,
      text,
      ...(structured !== undefined && { structured }),
      ...(errorText && { error: errorText }),
      turns: job.turns,
      usage,
      model: last?.providerID && last.modelID ? `${last.providerID}/${last.modelID}` : job.model,
      durationMs: Date.now() - job.startedAt,
      ...(worktree && { worktree }),
      ...(fullOutputPath && { fullOutputPath }),
    });
  }
}

/**
 * V2's execution events are asynchronous: the next provider request can already be in
 * flight before our interrupt arrives. Its API has no enforceable per-invocation limit.
 * Do not silently run an uncapped agent when the caller supplied a budget.
 */
const SCHEMA_REMINDER =
  "End your answer with only the JSON that the output schema in your instructions asks for.";
const SCHEMA_REASKS = 1;

function requireTurnCap(client: OpencodeClient, maxTurns: number | undefined): void {
  if (client.apiVersion === 2 && maxTurns !== undefined) {
    throw new Error(
      "OpenCode 2 cannot enforce max_turns. Use OpenCode 1 for capped runs, or omit the limit explicitly.",
    );
  }
}

function emptyUsage(): Usage {
  return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function sessionUsage(s: SessionInfo): Usage {
  return {
    cost: s.cost ?? 0,
    input: s.tokens?.input ?? 0,
    output: s.tokens?.output ?? 0,
    reasoning: s.tokens?.reasoning ?? 0,
    cacheRead: s.tokens?.cache.read ?? 0,
    cacheWrite: s.tokens?.cache.write ?? 0,
  };
}

/** opencode checks all file-mutating tools against the single `edit` permission. */
const EDIT_TOOL_IDS = new Set(["edit", "write", "apply_patch", "multiedit", "patch"]);

function permissionOf(toolId: string): string {
  return EDIT_TOOL_IDS.has(toolId) ? "edit" : toolId;
}

function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["command", "filePath", "path", "pattern", "url", "query", "description"]) {
    const v = input[key];
    if (typeof v === "string" && v) return v.length > 120 ? `${v.slice(0, 117)}...` : v;
  }
  return "";
}
