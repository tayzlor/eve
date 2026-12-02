import { describe, expect, it } from "vitest";

import type { CompactionCallResult, CompactionContext } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { openaiNativeCompaction } from "./native.js";

const record: StoredHistoryMessage = {
  content: [
    {
      kind: "openai.compaction",
      providerOptions: {
        openai: { encryptedContent: "STATE", itemId: "cmp_1", type: "compaction" },
      },
      type: "custom",
    },
  ],
  role: "assistant",
};

function compact(history: readonly StoredHistoryMessage[]) {
  const ctx = {
    history,
    model: { contextWindowTokens: 1_000, modelId: "gpt-5", provider: "openai.responses" },
    overflow: false,
    requested: true,
    tokens: 10,
  } as CompactionContext;
  return openaiNativeCompaction(ctx, {
    call: async () => ({ messages: [record] }) as CompactionCallResult,
    fraction: 0.5,
    gateway: false,
  });
}

describe("openaiNativeCompaction", () => {
  it("keeps the latest person's message after the record", async () => {
    const kept = await compact([
      { content: "First", kind: "user", role: "user" },
      { content: "Delegated result", kind: "task.result", role: "user" },
      { content: "Second", kind: "user", role: "user" },
    ]);

    expect(kept).toEqual([record, { content: "Second", kind: "user", role: "user" }]);
  });

  it("keeps the latest framework message after the record when no person's message is in the history", async () => {
    const kept = await compact([
      { content: "Summary", kind: "context.compaction", role: "user" },
      { content: "Instructions", kind: "context.instruction", role: "user" },
      { content: "Delegated result", kind: "task.result", role: "user" },
    ]);

    expect(kept).toEqual([
      record,
      { content: "Delegated result", kind: "task.result", role: "user" },
    ]);
  });

  it("sends the record alone when the history holds no user message to keep", async () => {
    expect(
      await compact([{ content: "Summary", kind: "context.compaction", role: "user" }]),
    ).toEqual([record]);
  });
});
