// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/mcp", name: "budgetedMcpTool" },
  {
    from: "@absolutejs/mcp",
    name: "createMcpClient",
    methods: ["callTool", "callToolAsTask"],
  },
];
function inspect(input, { absent, unknown }) {
  function mcp(r, c) {
    if (c.name === "budgetedMcpTool") {
      r.callback("execute");
      r.callback("resolveBudget", true);
      const policy = r.get("budgetPolicy");
      if (policy === unknown) r.pending.add("budgetPolicy");
      else if (
        policy !== absent &&
        policy !== "automatic" &&
        policy !== "explicit"
      )
        r.errors.add("Use automatic or explicit budgeting");
      if (r.object("tool")) {
        r.callback("tool.handler");
        for (const key of [
          "tool.authorization",
          "tool.commerce",
          "tool.coaz",
        ]) {
          const v = r.get(key);
          if (v === unknown && !c.objectLiteral?.(key)) r.pending.add(key);
          else if (v !== absent && v)
            r.errors.add(
              "Preserve tool authorization and commerce outside the budget wrapper",
            );
        }
        if (r.get("tool.taskSupport") === unknown) r.pending.add("taskSupport");
        if (r.get("tool.taskSupport") === "required")
          r.errors.add("Do not wrap a required deferred task");
      }
      return;
    }
    if (!c.method) {
      timeout(r);
      r.text("url");
      const decision = c.members?.("authorizeTool", "returned");
      if (decision) {
        const field = (key) => decision.findLast((row) => row.name === key);
        const mode = field("execution")?.literal("$self");
        if (mode === unknown) r.pending.add("execution mode");
        else if (mode === "side-effect") {
          const ledger = field("ledger"),
            durable = ledger?.literal("durable"),
            expires = field("approval")?.literal("expiresAt");
          if (durable === unknown || expires === unknown)
            r.pending.add("approval or ledger");
          if (durable !== true && durable !== unknown)
            r.errors.add("Require a durable MCP tool ledger");
          if (ledger?.object("$self")) {
            const execute = ledger.callback("execute");
            if (execute === unknown) r.pending.add("ledger.execute");
            else if (execute !== true) r.errors.add("Provide ledger.execute");
          }
          if (
            expires !== unknown &&
            (typeof expires !== "number" ||
              !Number.isSafeInteger(expires) ||
              expires <= Date.now())
          )
            r.errors.add("Provide an unexpired tool approval");
        } else if (mode !== "read-only")
          r.errors.add("Return an MCP tool execution policy");
      } else if (c.callback?.("authorizeTool") === true) {
        if (c.returnLiteral?.("authorizeTool") !== unknown)
          r.errors.add("Return an MCP tool policy object");
        else r.pending.add("tool execution policy");
      }
      return;
    }
    text(r, "tool name", r.get("$self"));
    const auth = c.receiverCallback?.("authorizeTool");
    if (auth === unknown) r.pending.add("authorizeTool");
    else if (auth !== true)
      r.errors.add("Configure authorizeTool before calling tools");
    const args = c.argumentLiteral(1);
    if (c.method === "callToolAsTask") {
      const ttl = c.argumentLiteral(2, "ttl");
      if (ttl !== absent)
        range(r, "task ttl", ttl, 0, Number.MAX_SAFE_INTEGER, true);
    }
    if (args !== absent) {
      if (
        args !== unknown ||
        c.argumentMembers?.(1, "$self", "list") ||
        c.argumentCallback?.(1) === true
      )
        r.errors.add("Pass tool arguments as an object");
      else if (!c.argumentMembers?.(1, "$self", "registry"))
        r.pending.add("tool arguments");
    }
  }
  function timeout(r) {
    if (r.get("timeoutMs") !== absent)
      range(r, "timeoutMs", r.get("timeoutMs"), 1, 2147483647, true);
  }
  function range(r, key, v, min, max, integer = false) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < min ||
      v > max ||
      (integer && !Number.isSafeInteger(v))
    )
      r.errors.add("Invalid range for " + key);
  }
  function text(r, key, v) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !v.trim())
      r.errors.add("Provide nonblank " + key);
  }
  mcp(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "mcp diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
