import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { JsonObject } from "#shared/json.js";

const OPENAI_COMPACTION_KIND = "openai.compaction";

function isCompactionItem(part: unknown): boolean {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "custom" &&
    (part as { kind?: unknown }).kind === OPENAI_COMPACTION_KIND
  );
}

interface MessageLike {
  readonly role: string;
  readonly content: unknown;
}

function holdsItem(message: MessageLike | undefined): boolean {
  return (
    message?.role === "assistant" &&
    Array.isArray(message.content) &&
    message.content.some(isCompactionItem)
  );
}

export function holdsOpenAICompaction(history: readonly MessageLike[]): boolean {
  return history.some(holdsItem);
}

export function splitAtOpenAICompaction<Message extends MessageLike>(
  history: readonly Message[],
): {
  readonly kept: readonly Message[];
  readonly rest: readonly Message[];
} {
  const at = history.findLastIndex(holdsItem) + 1;
  return { kept: history.slice(0, at), rest: history.slice(at) };
}

export function endsWithOpenAICompaction(history: readonly StoredHistoryMessage[]): boolean {
  return holdsItem(history.at(-1));
}

export function awaitsReplyAfterOpenAICompaction(
  history: readonly StoredHistoryMessage[],
): boolean {
  return (
    holdsOpenAICompaction(history) &&
    splitAtOpenAICompaction(history).rest.every((message) => message.role === "user")
  );
}

export function pinnedToOpenAI(
  providerOptions: Record<string, JsonObject> | undefined,
): Record<string, JsonObject> {
  const gateway = providerOptions?.gateway;
  const configured = gateway?.only;
  if (!Array.isArray(configured)) {
    return { ...providerOptions, gateway: { ...gateway, only: ["openai"] } };
  }
  if (!configured.includes("openai")) {
    throw new Error(
      `The history holds an OpenAI compaction record, which only OpenAI can read, and this agent's gateway.only (${configured.join(", ")}) excludes openai, so eve did not send the history.`,
    );
  }
  return { ...providerOptions, gateway: { ...gateway, only: ["openai"] } };
}

export function withoutOpenAICompaction<Message extends MessageLike>(
  messages: readonly Message[],
): Message[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [message];
    const kept = message.content.filter((part) => !isCompactionItem(part));
    if (kept.length === message.content.length) return [message];
    return kept.length === 0 ? [] : [{ ...message, content: kept }];
  });
}
