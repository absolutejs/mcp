import { expect, test } from "bun:test";
import { mcpToolErrorText } from "../src/toolError";

test("reads native and serialized tool and protocol failures", () => {
  const result = {
    content: [
      { type: "image", data: "private" },
      {
        type: "text",
        text: JSON.stringify({
          requestId: "private",
          status: "failed",
          result: "access_blocked: Challenge",
        }),
      },
    ],
    isError: true,
  };
  expect(mcpToolErrorText(result)).toBe("access_blocked: Challenge");
  expect(mcpToolErrorText(JSON.stringify(result))).toBe(
    "access_blocked: Challenge",
  );
  expect(
    mcpToolErrorText({ error: { code: -1, message: "Invalid arguments" } }),
  ).toBe("Invalid arguments");
  expect(
    mcpToolErrorText({ structuredContent: { error: "Missing input" } }),
  ).toBe("Missing input");
  expect(mcpToolErrorText("  Plain error ")).toBe("Plain error");
});
test("skips truncated JSON, attachments, metadata and unbounded nesting", () => {
  const circular = { result: {} };
  circular.result = circular;
  for (const value of [
    circular,
    undefined,
    '{ "content": [',
    {
      content: [{ type: "resource", text: "private" }],
      _meta: { message: "private" },
    },
    '{"requestId":"hidden"}',
  ])
    expect(mcpToolErrorText(value)).toBeUndefined();
});
