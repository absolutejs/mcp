// Extract only message-bearing fields. Never stringify arbitrary metadata or
// attachments. Redact sensitive data before calling this for persistent logs.
export const mcpToolErrorText = (result: unknown): string | undefined => {
  let remaining = 64;
  const read = (value: unknown, depth: number): string | undefined => {
    if (depth > 8 || --remaining < 0) return;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return;
      if (/^[{["]/u.test(text)) {
        if (text.length > 131072) return;
        try {
          return read(JSON.parse(text), depth + 1);
        } catch {
          // Older audit rows may be cut off mid-envelope.
          return;
        }
      }
      return text;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 16)) {
        if (item && typeof item === "object" && item.type === "text") {
          const message = read(item.text, depth + 1);
          if (message) return message;
        }
      }
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of [
      "error",
      "message",
      "result",
      "content",
      "structuredContent",
    ]) {
      if (!Object.hasOwn(record, key)) continue;
      const message = read(record[key], depth + 1);
      if (message) return message;
    }
  };
  return read(result, 0);
};
