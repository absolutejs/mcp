/**
 * `@absolutejs/mcp/health` — the MCP package's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createMcpHealthChecks() });
 *
 * Nothing to wire: every request, sign-in, tool call, session and task store
 * operation, audit hook and call to a remote MCP server is recorded as it
 * happens. Quiet is never broken: a server nobody has connected to passes.
 *
 * Callers can send anything, so what a caller can cause never fails a check on
 * its own: a tool that answers `isError`, an unknown tool, a refused token, a
 * caller out of credits. Messages name tools and operations, never arguments,
 * results or a tool's error text.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  mcpDeafBuses,
  mcpHealthEvents,
  mcpRunningCalls,
  mcpWorkedBefore,
  type McpHealthEvent,
  type McpHealthSeries,
} from "./healthLog";

export { clearMcpHealthLog, type McpHealthEvent } from "./healthLog";

export type McpHealthCheckName =
  | "mcp_requests"
  | "mcp_sign_in"
  | "mcp_tools"
  | "mcp_tool_errors"
  | "mcp_sessions"
  | "mcp_tasks"
  | "mcp_audit"
  | "mcp_commerce"
  | "mcp_remote_servers"
  | "mcp_remote_sign_in";

export type McpHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A tool throwing an ordinary error, which bad input can cause, counts a
   *  third as much as one that lost a dependency. */
  failAfter?: number;
  /** A plain tool call still running after this long is reported. Background
   *  tasks are not counted. Default 10 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Name remote server hosts in messages. Off by default: they can be
   *  customers' own servers, and `/readyz` is often reachable by anyone. */
  nameRemoteServers?: boolean;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly McpHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<McpHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/mcp";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_STUCK_MS = 10 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* A lost dependency is the app's fault; an ordinary throw may be bad input. */
const DEPENDENCY_WEIGHT = 3;
/* Refused tokens in a row worth a look. Expired ones are routine. */
const REFUSED_IN_A_ROW = 10;
/* No client can get anywhere without these; the rest can fail on arguments. */
const CORE_METHODS = new Set(["initialize", "tools/call", "tools/list"]);
/* A remote server refusing one user's account says nothing about the server. */
const REMOTE_DOWN = new Set(["malformed", "network", "outage"]);

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const isDependency = (event: McpHealthEvent) =>
  event.kind === "network" || event.kind === "outage";

/** The failures since the last success, oldest first. */
const failuresInRow = (events: readonly McpHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const byKey = (events: readonly McpHealthEvent[]) => {
  const groups = new Map<string, McpHealthEvent[]>();
  for (const event of events) {
    const group = groups.get(event.key);
    if (group) group.push(event);
    else groups.set(event.key, [event]);
  }

  return groups;
};

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const because = (event: McpHealthEvent | undefined) =>
  event?.error ? `: ${event.error}` : "";

export const createMcpHealthChecks = (options: McpHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const minutes = `${windowMs / MINUTE} min`;
  const inWindow = (series: McpHealthSeries) =>
    mcpHealthEvents(series).filter((event) => event.at >= now() - windowMs);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: McpHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each operation, method or host is judged by itself, so one that always
   * fails can't hide behind the others. `mayFail` says which may fail the
   * check rather than warn. */
  const judge = (
    events: readonly McpHealthEvent[],
    words: {
      failed: (key: string) => string;
      working: string;
      mayFail?: (key: string, row: readonly McpHealthEvent[]) => boolean;
    },
  ) => {
    const failures = events.filter((event) => !event.ok);
    const rows = [...byKey(events)]
      .map(([key, list]) => ({ key, row: failuresInRow(list) }))
      .toSorted((left, right) => right.row.length - left.row.length);
    const longest = rows[0];
    const observed = {
      failures: failures.length,
      failuresInRow: longest?.row.length ?? 0,
      successes: events.length - failures.length,
      windowMs,
    };
    if (failures.length === 0) return verdict("pass", words.working, observed);
    const down = rows.find(
      ({ key, row }) =>
        row.length >= failAfter && (words.mayFail?.(key, row) ?? true),
    );
    if (down)
      return verdict(
        "fail",
        `${words.failed(down.key)} ${plural(down.row.length, "time")} in a row${because(down.row.at(-1))}`,
        observed,
      );
    const last = failures.at(-1);

    return verdict(
      "warn",
      `${words.failed(last?.key ?? "")}; ${plural(failures.length, "failure")} in the last ${minutes}`,
      observed,
    );
  };

  add(
    "mcp_requests",
    {
      audience: "public",
      impact: "major_outage",
      summary:
        "AI apps connected to this one can't use it: opening a connection, listing tools or calling them fails before any tool runs.",
      title: "AI app connections",
    },
    () =>
      judge(inWindow("requests"), {
        failed: (key) => `\`${key}\` requests failed`,
        mayFail: (key) => CORE_METHODS.has(key),
        working: "Requests are answered",
      }),
  );

  add(
    "mcp_sign_in",
    {
      audience: "public",
      impact: "major_outage",
      summary:
        "AI apps can't sign in to this one: the sign-in check itself keeps failing, so nobody's access can be confirmed.",
      title: "AI app sign-in",
    },
    () => {
      const events = inWindow("authorization");
      const result = judge(
        events.filter((event) => event.key === "authorize"),
        { failed: () => "The sign-in check failed", working: "Sign-in works" },
      );
      const refused = failuresInRow(
        events.filter((event) => event.key === "tokens"),
      ).length;
      const observed = { ...result.observed, refusedInRow: refused };
      // The reason can come from a key server or a database: team eyes only.
      const message = result.message?.replace(/ in a row: .*$/su, " in a row");
      if (result.status !== "pass" || refused < REFUSED_IN_A_ROW)
        return verdict(result.status, message ?? "", observed);

      return verdict(
        "warn",
        `The last ${refused} requests with a token were all refused: if that isn't one stale client, check the issuer, audience and signing key`,
        observed,
      );
    },
  );

  const toolScore = (row: readonly McpHealthEvent[]) =>
    row.reduce(
      (score, event) => score + (isDependency(event) ? DEPENDENCY_WEIGHT : 1),
      0,
    );
  const toolsFailAt = failAfter * DEPENDENCY_WEIGHT;

  add(
    "mcp_tools",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Connected AI apps reach this one, but its tools keep failing, whichever one they try.",
      title: "AI tools",
    },
    () => {
      const events = inWindow("tools");
      const row = failuresInRow(events);
      const tools = new Set(row.map((event) => event.key)).size;
      const observed = {
        failuresInRow: row.length,
        successes: events.filter((event) => event.ok).length,
        toolsFailing: tools,
        windowMs,
      };
      // One tool failing is `mcp_tool_errors`; this is about all of them.
      if (tools < 2 || row.length < failAfter)
        return verdict("pass", "Tools are working", observed);

      return verdict(
        toolScore(row) >= toolsFailAt ? "fail" : "warn",
        `The last ${row.length} tool calls all failed, across ${tools} tools`,
        observed,
      );
    },
  );

  add(
    "mcp_tool_errors",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "A tool throws every time it is called, or a call to it never finishes.",
      title: "Failing AI tools",
    },
    () => {
      const events = inWindow("tools");
      const failing = [...byKey(events)]
        .map(([tool, list]) => ({ row: failuresInRow(list), tool }))
        .filter(({ row }) => row.length >= failAfter)
        .toSorted((left, right) => toolScore(right.row) - toolScore(left.row));
      const stuck = mcpRunningCalls().filter(
        (call) => now() - call.startedAt >= stuckAfterMs,
      );
      const observed = {
        failures: events.filter((event) => !event.ok).length,
        failing: failing.map(({ tool }) => tool),
        stuck: stuck.length,
        windowMs,
      };
      const worst = failing[0];
      if (worst) {
        const failed = toolScore(worst.row) >= toolsFailAt;

        return verdict(
          failed ? "fail" : "warn",
          `\`${worst.tool}\` threw on its last ${worst.row.length} calls${
            worst.row.every(isDependency)
              ? " (it can't reach something it needs)"
              : ""
          }${failing.length > 1 ? `, and ${plural(failing.length - 1, "other tool")} too` : ""}`,
          observed,
        );
      }
      const oldest = stuck.toSorted(
        (left, right) => left.startedAt - right.startedAt,
      )[0];
      if (oldest)
        return verdict(
          "warn",
          `${plural(stuck.length, "tool call")} still running after ${Math.floor((now() - oldest.startedAt) / MINUTE)} min, the oldest \`${oldest.tool}\``,
          observed,
        );

      return verdict("pass", "No tool keeps failing", observed);
    },
  );

  add(
    "mcp_sessions",
    {
      audience: "team",
      impact: "major_outage",
      summary:
        "Connected AI apps lose their session or their answers: the session store refuses, or this instance can't hear answers other instances receive.",
      title: "AI app sessions",
    },
    () => {
      const deaf = mcpDeafBuses();
      const result = judge(inWindow("sessions"), {
        failed: (key) =>
          key === "publish"
            ? "Passing an answer to the other instances failed"
            : `Session store ${key} failed`,
        working: "Sessions are kept",
      });
      const routing = byKey(inWindow("routing"));
      const unknown = failuresInRow(routing.get("sessions") ?? []).length;
      const unplaced = failuresInRow(routing.get("answers") ?? []).length;
      const observed = {
        ...result.observed,
        deafAnswerBuses: deaf.length,
        unknownSessionsInRow: unknown,
        unplacedAnswersInRow: unplaced,
      };
      if (deaf.length > 0)
        return verdict(
          "fail",
          `This instance couldn't subscribe to the answer bus, so its sessions fail until it restarts: ${deaf[0]}`,
          observed,
        );
      if (result.status !== "pass")
        return verdict(result.status, result.message ?? "", observed);
      if (unknown >= failAfter)
        return verdict(
          "warn",
          `The last ${unknown} sessions clients asked for were unknown here: with several instances, share a session store`,
          observed,
        );
      if (unplaced >= failAfter)
        return verdict(
          "warn",
          `The last ${unplaced} answers from users matched no waiting question: with several instances, configure an answer bus`,
          observed,
        );

      return verdict("pass", "Sessions are kept", observed);
    },
  );

  add(
    "mcp_tasks",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "Background work started from an AI app can't be saved or read back, so results are lost or stay on 'working'.",
      title: "AI background tasks",
    },
    () =>
      judge(inWindow("tasks"), {
        failed: (key) => `Task store ${key} failed`,
        working: "Tasks are saved and read",
      }),
  );

  add(
    "mcp_audit",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Tool calls aren't being written down. If the failing hook is onCallStart, tools don't run at all.",
      title: "AI tool audit trail",
    },
    () =>
      judge(inWindow("audit"), {
        failed: (key) => `The \`${key}\` hook failed`,
        working: "Tool calls are recorded",
      }),
  );

  add(
    "mcp_commerce",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Purchases and paid tools are hidden from AI apps, because looking up what each one allows keeps failing.",
      title: "Purchases in AI apps",
    },
    () =>
      judge(inWindow("commerce"), {
        failed: () =>
          "The commerce policy lookup failed, hiding paid tools from everyone,",
        working: "Commerce policy is available",
      }),
  );

  const hostName = (host: string, unnamed: string) =>
    options.nameRemoteServers ? host : unnamed;

  add(
    "mcp_remote_servers",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "An MCP server this app uses worked before and has stopped answering. One that refuses an account, or never worked, only warns.",
      title: "Connected MCP servers",
    },
    () =>
      judge(inWindow("remote"), {
        failed: (host) =>
          `Calls to ${hostName(host, "a connected MCP server")} failed`,
        mayFail: (host, row) =>
          mcpWorkedBefore(host) &&
          row.slice(-failAfter).every((event) => REMOTE_DOWN.has(event.kind)),
        working: "Connected MCP servers answer",
      }),
  );

  add(
    "mcp_remote_sign_in",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Signing in to a connected MCP server fails, or the sign-in can't be saved, so users have to connect it again.",
      title: "Connected MCP server sign-in",
    },
    () =>
      judge(inWindow("remote_sign_in"), {
        failed: (key) =>
          key.startsWith("token storage")
            ? `Remote sign-in ${key} failed`
            : `Signing in to ${hostName(key, "a connected MCP server")} failed`,
        mayFail: (key, row) =>
          key.startsWith("token storage") ||
          (mcpWorkedBefore(key) &&
            row
              .slice(-failAfter)
              .every((event) => REMOTE_DOWN.has(event.kind))),
        working: "Remote sign-ins work",
      }),
  );

  return checks;
};
