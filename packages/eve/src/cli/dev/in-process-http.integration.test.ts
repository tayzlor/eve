import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { Client } from "#client/index.js";
import { defineAgent } from "#definitions/code-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";

describe("in-process HTTP dev server", () => {
  it("serves eve/client over a plain Node HTTP server with zero Nitro", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello over plain Node HTTP."),
        modelId: "in-process-http-scripted",
        provider: "eve-test",
      }),
    );
    const agent = defineAgent({
      instructions: "Be concise.",
      model: { model, modelContextWindowTokens: 200_000 },
      name: "http-dev-agent",
    });

    const server = await startInProcessHttpServer({ agent });
    try {
      const client = new Client({ baseUrl: server.url });
      const health = await client.health();
      expect(health.ok).toBe(true);

      const { delivery, session } = await client.sessions.create({ message: "Hi" });
      const result = await delivery.result();
      expect(result.reply).toBe("Hello over plain Node HTTP.");
      expect(session.id).toBeTruthy();

      await (await session.end()).result();
    } finally {
      await server.close();
    }
  });
});
