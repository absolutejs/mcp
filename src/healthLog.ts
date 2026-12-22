// What the package saw while it ran, for the checks in `@absolutejs/mcp/health`:
// requests, sign-in, tool calls, sessions, background tasks, audit hooks, and
// the calls this app makes to other MCP servers.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No arguments, results, tokens
// or tool error text are kept: those can hold customer data.
import type { McpTaskStore } from "./types";

export type McpHealthSeries =
  | "audit"
  | "authorization"
  | "commerce"
  | "remote"
  | "remote_sign_in"
  | "requests"
  | "routing"
  | "sessions"
  | "tasks"
  | "tools";

export type McpHealthEvent = {
  at: number;
  /** What it happened to: a tool, a method, a store operation, a host. */
  key: string;
  /** "success", "network", "outage", "authentication", "error", … */
  kind: string;
  ok: boolean;
  /** Only for the app's own infrastructure (stores, hooks), never for tools. */
  error?: string;
};

type RunningCall = { startedAt: number; tool: string };

type McpHealthLog = {
  /** Answer buses that could not subscribe, with the reason. */
  deafBuses: Map<symbol, string>;
  lastSuccess: Map<string, number>;
  running: Map<symbol, RunningCall>;
  series: Map<McpHealthSeries, McpHealthEvent[]>;
  /** Remote hosts that have answered this process at least once. */
  workedBefore: Set<string>;
};

const RETENTION_MS = 60 * 60_000;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const MAX_ERROR_LENGTH = 300;
const SUCCESS_SPACING_MS = 1_000;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;
const STATE = Symbol.for("@absolutejs/mcp/health-log");

const isLog = (value: unknown): value is McpHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "running") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: McpHealthLog = {
    deafBuses: new Map(),
    lastSuccess: new Map(),
    running: new Map(),
    series: new Map(),
    workedBefore: new Set(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const errorText = (error: unknown) => {
  let message = "unknown error";
  if (error instanceof Error) ({ message } = error);
  else if (typeof error === "string") message = error;

  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : message;
};

/** Keys can be hosts a user typed, so neither collection may grow forever. */
const trimOldest = (keys: Map<string, number> | Set<string>) => {
  if (keys.size <= MAX_KEYS) return;
  const oldest = keys.keys().next();
  if (!oldest.done) keys.delete(oldest.value);
};

const append = (series: McpHealthSeries, event: McpHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  const oldest = event.at - RETENTION_MS;
  log.series.set(
    series,
    events.filter((entry) => entry.at >= oldest).slice(-MAX_EVENTS),
  );
};

/** What an HTTP status says about the server that sent it. */
export const mcpStatusKind = (status: number) => {
  if (status === HTTP_UNAUTHORIZED) return "authentication";
  if (status === HTTP_FORBIDDEN) return "permission";
  if (status === HTTP_TOO_MANY) return "rate-limited";
  if (status >= HTTP_SERVER_ERROR) return "outage";

  return "rejected";
};

/** "network" for an unreachable dependency, "outage" for a 5xx the package
 *  reports in its own words, otherwise "error". Follows `cause`, where database
 *  drivers put the real reason. */
export const mcpErrorKind = (error: unknown): string => {
  const code: unknown =
    error instanceof Error ? Reflect.get(error, "code") : undefined;
  const text = `${typeof code === "string" ? code : ""} ${
    error instanceof Error ? error.name : ""
  } ${errorText(error)}`;
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|ConnectionClosed|CONNECTION_(?:CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|TimeoutError|AbortError|fetch failed|unable to connect|socket (?:hang up|connection was closed)|connection (?:closed|refused|reset|terminated|timed out)|timed out/iu.test(
      text,
    )
  )
    return "network";
  const status = /failed with (\d{3})\b/u.exec(text)?.[1];
  if (status) return mcpStatusKind(Number(status));
  if (error instanceof Error && error.cause !== undefined)
    return mcpErrorKind(error.cause);

  return "error";
};

/** Successes are spaced a second apart, but the first one after a failure is
 *  always kept: "in a row" must mean nothing worked in between. */
export const recordMcpSuccess = (
  series: McpHealthSeries,
  key: string,
  when = Date.now(),
) => {
  if (series === "remote" || series === "remote_sign_in") {
    log.workedBefore.add(key);
    trimOldest(log.workedBefore);
  }
  const spacing = `${series}:${key}`;
  const last = log.lastSuccess.get(spacing);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(spacing, when);
  trimOldest(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordMcpFailure = (
  series: McpHealthSeries,
  key: string,
  kind: string,
  error?: unknown,
  when = Date.now(),
) => {
  log.lastSuccess.delete(`${series}:${key}`);
  append(series, {
    at: when,
    key,
    kind,
    ok: false,
    ...(error !== undefined && { error: errorText(error) }),
  });
};

/** Run one operation of the app's own infrastructure and record how it went. */
export const watchMcpOperation = async <Value>(
  series: McpHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
) => {
  try {
    const value = await run();
    recordMcpSuccess(series, key);

    return value;
  } catch (error) {
    recordMcpFailure(series, key, mcpErrorKind(error), error);
    throw error;
  }
};

/** A tool call is running; the returned function says it finished. */
export const beginMcpToolCall = (tool: string, startedAt = Date.now()) => {
  const call = Symbol(tool);
  log.running.set(call, { startedAt, tool });

  return () => log.running.delete(call);
};

/** A session registry's answer bus could not subscribe: this process will not
 *  hear answers other instances receive. The returned function forgets it. */
export const recordDeafMcpBus = (error: unknown) => {
  const bus = Symbol("mcp-answer-bus");
  log.deafBuses.set(bus, errorText(error));

  return () => log.deafBuses.delete(bus);
};

const watchedTaskStores = new WeakMap<McpTaskStore, McpTaskStore>();

/** The same task store, with each operation's outcome recorded. */
export const watchMcpTaskStore = (store: McpTaskStore) => {
  const existing = watchedTaskStores.get(store);
  if (existing) return existing;
  const watched: McpTaskStore = {
    claim: (id) => store.claim(id),
    cancel: (taskId) =>
      watchMcpOperation("tasks", "cancel", () => store.cancel(taskId)),
    get: (taskId) =>
      watchMcpOperation("tasks", "read", () => store.get(taskId)),
    list: (authorizationKey, options) =>
      watchMcpOperation("tasks", "list", () =>
        store.list(authorizationKey, options),
      ),
    save: (task) => watchMcpOperation("tasks", "save", () => store.save(task)),
    update: (taskId, update) =>
      watchMcpOperation("tasks", "update", () => store.update(taskId, update)),
  };
  watchedTaskStores.set(store, watched);

  return watched;
};

export const mcpHealthEvents = (series: McpHealthSeries) =>
  log.series.get(series) ?? [];

export const mcpRunningCalls = () => [...log.running.values()];

export const mcpDeafBuses = () => [...log.deafBuses.values()];

export const mcpWorkedBefore = (host: string) => log.workedBefore.has(host);

/** Forget everything recorded, for tests. */
export const clearMcpHealthLog = () => {
  log.deafBuses.clear();
  log.lastSuccess.clear();
  log.running.clear();
  log.series.clear();
  log.workedBefore.clear();
};
