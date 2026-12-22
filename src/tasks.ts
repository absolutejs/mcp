import type { McpTask, McpTaskStore } from "./types";

const clone = <Value>(value: Value): Value => structuredClone(value);

export const createMemoryMcpTaskStore = (): McpTaskStore => {
  const tasks = new Map<string, McpTask>();

  return {
    claim(id) {
      const task = tasks.get(id);
      if (
        !task ||
        task.status !== "working" ||
        task.started ||
        task.cancelRequested
      )
        return false;
      task.started = true;
      return true;
    },
    cancel: (taskId) => {
      const task = tasks.get(taskId);
      if (!task || ["cancelled", "completed", "failed"].includes(task.status))
        return;
      tasks.set(taskId, {
        ...task,
        lastUpdatedAt: new Date().toISOString(),
        ...(task.started
          ? { cancelRequested: true, statusMessage: "Cancellation requested" }
          : { status: "cancelled" as const }),
      });
    },
    get: (taskId) => {
      const task = tasks.get(taskId);

      return task === undefined ? null : clone(task);
    },
    list: (authorizationKey, { limit, offset }) =>
      [...tasks.values()]
        .filter((task) => task.authorizationKey === authorizationKey)
        .sort((left, right) =>
          right.lastUpdatedAt.localeCompare(left.lastUpdatedAt),
        )
        .slice(offset, offset + limit)
        .map(clone),
    save: (task) => {
      tasks.set(task.taskId, clone(task));
    },
    update: (taskId, update) => {
      const task = tasks.get(taskId);
      if (task === undefined) return null;
      if (["cancelled", "completed", "failed"].includes(task.status)) {
        return clone(task);
      }
      const next: McpTask = {
        ...task,
        ...update,
        lastUpdatedAt: new Date().toISOString(),
      };
      tasks.set(taskId, next);

      return clone(next);
    },
  };
};

export const publicMcpTask = ({ authorizationKey, ...task }: McpTask) => {
  void authorizationKey;
  const {
    started,
    cancelRequested,
    reviewRequired,
    error,
    inputRequests,
    pollIntervalMs,
    result,
    ttlMs,
    ...rest
  } = task;
  void error;
  void inputRequests;
  void result;
  return {
    ...rest,
    ...(pollIntervalMs === undefined ? {} : { pollInterval: pollIntervalMs }),
    ttl: ttlMs,
  };
};
