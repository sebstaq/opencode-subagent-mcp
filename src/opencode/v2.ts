import type { PermissionRule } from "../permissions.js";
import type {
  AgentInfo,
  MessagePart,
  MessageWithParts,
  OpencodeEvent,
  SessionInfo,
} from "./client.js";

export type V2Session = Omit<SessionInfo, "directory" | "title"> & {
  title?: string;
  location: { directory: string };
  metadata?: { "opencode-subagent-mcp"?: boolean; outputSchema?: Record<string, unknown> };
};

type V2Error = { type: string; message?: string };

export type V2Message = {
  id: string;
  type: string;
  time: { created: number; completed?: number };
  text?: string;
  outcome?: string;
  content?: (MessagePart & { name?: string })[];
  model?: { id: string; providerID: string };
  cost?: SessionInfo["cost"];
  tokens?: SessionInfo["tokens"];
  error?: V2Error;
};

/**
 * V2 errors carry a `type`; the runner reads V1 error names. An interrupted step (stopped, or
 * its server shut down) is V1's MessageAbortedError; other types keep their V2 name.
 */
function errorInfo(error: V2Error) {
  const name = error.type === "aborted" ? "MessageAbortedError" : error.type;
  return { name, data: { message: error.message ?? error.type } };
}

/** Normalize the projected V2 transcript into the runner's oldest-first message view. */
export function projectV2Messages(sessionID: string, newestFirst: V2Message[]): MessageWithParts[] {
  return newestFirst.toReversed().flatMap((m): MessageWithParts[] => {
    const base = { id: m.id, sessionID, time: m.time };
    if (m.type === "user") {
      return [{ info: { ...base, role: "user" }, parts: [] }];
    }
    if (m.type === "assistant") {
      return [
        {
          info: {
            ...base,
            role: "assistant",
            cost: m.cost,
            tokens: m.tokens,
            modelID: m.model?.id,
            providerID: m.model?.providerID,
            error: m.error && errorInfo(m.error),
          },
          parts: (m.content ?? []).map((p) => ({
            ...p,
            tool: p.name,
          })),
        },
      ];
    }
    // A provider can fail before any assistant message exists. Preserve the terminal
    // error in the polled transcript even if the SSE connection missed the failure.
    if (m.type === "idle" && m.error) {
      return [{ info: { ...base, role: "assistant", error: errorInfo(m.error) }, parts: [] }];
    }
    return [];
  });
}

/** V2 names the command tool "shell" and nested runs "subagent". Rule order is significant. */
export function v2Permissions(rules: readonly PermissionRule[]) {
  return rules.map(({ permission, pattern, action }) => ({
    action: permission === "bash" ? "shell" : permission === "task" ? "subagent" : permission,
    resource: pattern,
    effect: action,
  }));
}

/** Scope wildcard grants to the allowlist without requiring a tool inventory from V2. */
export function restrictV2Rules(
  rules: readonly PermissionRule[],
  allowed: readonly string[],
): PermissionRule[] {
  const names = new Set(allowed.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)));
  const out: PermissionRule[] = [{ permission: "*", pattern: "*", action: "deny" }];
  for (const rule of rules) {
    if (rule.permission === "*") {
      for (const name of names) out.push({ ...rule, permission: name });
    } else if (
      names.has(rule.permission) ||
      (rule.permission === "external_directory" && rule.action !== "allow")
    ) {
      out.push(rule);
    }
  }
  return out;
}

export type V2Agent = AgentInfo & { id: string; hidden: boolean };

export function parseV2Event(
  text: string,
  toolNames: Map<string, string> = new Map(),
): OpencodeEvent | undefined {
  let obj: { type?: string; location?: { directory?: string }; data?: Record<string, unknown> };
  try {
    obj = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!obj || typeof obj.type !== "string" || !obj.data) return undefined;
  const { directory } = obj.location ?? {};
  const data = obj.data;
  const part = (properties: Record<string, unknown>) => ({
    directory,
    type: "message.part.updated",
    properties: { sessionID: data.sessionID, part: properties },
  });
  switch (obj.type) {
    case "session.created":
    case "session.updated":
      return {
        directory,
        type: obj.type,
        properties: { info: { id: data.sessionID, parentID: data.parentID } },
      };
    case "session.execution.succeeded":
    case "session.execution.interrupted":
      return { directory, type: "session.idle", properties: data };
    case "session.execution.failed": {
      const error = data.error as V2Error | undefined;
      // The runner polls the transcript after failure, including when no assistant replied.
      return {
        directory,
        type: "session.error",
        properties: { ...data, error: error && errorInfo(error) },
      };
    }
    case "session.step.ended":
      return part({ id: data.assistantMessageID, type: "step-finish" });
    case "session.tool.input.started":
      if (typeof data.id === "string" && typeof data.name === "string") {
        toolNames.set(data.id, data.name);
      }
      return undefined;
    case "session.tool.success":
      if (typeof data.id === "string") toolNames.delete(data.id);
      return undefined;
    case "session.tool.called":
    case "session.tool.failed": {
      const id = data.id as string;
      const tool = (data.name as string | undefined) ?? toolNames.get(id) ?? "tool";
      if (obj.type === "session.tool.failed") toolNames.delete(id);
      return part({
        id,
        type: "tool",
        tool,
        state: {
          status: obj.type === "session.tool.failed" ? "error" : "running",
          input: data.input,
        },
      });
    }
    case "session.retry.scheduled": {
      const error = data.error as V2Error | undefined;
      return {
        directory,
        type: "session.status",
        properties: {
          sessionID: data.sessionID,
          status: { type: "retry", attempt: data.attempt, next: data.at, message: error?.message },
        },
      };
    }
    case "permission.asked":
      if (typeof data.action !== "string" || !Array.isArray(data.resources)) return undefined;
      return {
        directory,
        type: obj.type,
        properties: {
          id: data.id,
          sessionID: data.sessionID,
          permission: data.action,
          patterns: data.resources,
          always: data.save ?? [],
          metadata: data.metadata ?? {},
        },
      };
    default:
      return undefined;
  }
}
