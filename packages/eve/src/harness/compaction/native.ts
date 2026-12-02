import { belowThreshold, thresholdTokens } from "#public/experimental/compaction/budget.js";
import type {
  CompactionCallRequest,
  CompactionCallResult,
  CompactionContext,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import {
  awaitsReplyAfterOpenAICompaction,
  endsWithOpenAICompaction,
} from "#shared/openai-compaction-item.js";

export async function openaiNativeCompaction(
  ctx: CompactionContext,
  input: {
    readonly call: (request: CompactionCallRequest) => Promise<CompactionCallResult>;
    readonly fraction: number;
    readonly gateway: boolean;
  },
): Promise<readonly StoredHistoryMessage[] | undefined> {
  if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, input.fraction))) {
    return undefined;
  }
  if (awaitsReplyAfterOpenAICompaction(ctx.history)) return undefined;
  const { messages } = await input.call({
    messages: ctx.history,
    providerOptions: {
      openai: { compactionTrigger: true },
      ...(input.gateway && { gateway: { only: ["openai"] } }),
    },
  });
  if (!endsWithOpenAICompaction(messages)) {
    throw new Error(
      `${ctx.model.provider} ${ctx.model.modelId} answered the compaction request without a compaction record.`,
    );
  }
  const latestUser =
    ctx.history.findLast((message) => message.role === "user" && message.kind === "user") ??
    ctx.history.findLast(
      (message) => message.role === "user" && message.kind !== "context.compaction",
    );
  return latestUser === undefined ? messages : [...messages, latestUser];
}
