import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { draftOf } from "#definitions/combine.js";
import { section, type ToolTable } from "#definitions/definition.js";
import {
  fromPublicTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import { harnessDefinitions } from "#definitions/harness/definition.js";
import { runStage, stackOf } from "#definitions/harness/stack.js";
import { contributionsOf } from "#definitions/kernel.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("defineHarness and stack composition", () => {
  it("flattens nested harnesses and rejects unknown stages or misplaced extends: false", () => {
    const inner = defineHarness({ instructions: "Inner." });
    const outer = defineHarness([{ instructions: "Outer." }, inner]);
    expect(outer.layers).toHaveLength(2);

    expect(() => defineHarness({ bogus: true } as never)).toThrow('no "bogus" stage');
    expect(() =>
      defineHarness([{ extends: false, instructions: "Naked." }, { instructions: "Under." }]),
    ).toThrow("must be the last layer");
  });

  it("runs stages outermost first, memoizes below(), and skips ctx when unused", async () => {
    const makeCtx = vi.fn(() => ({ tag: "ctx" }));
    const empty = stackOf([]);
    const bottom = vi.fn(async () => "bottom");
    expect(await runStage(empty, "instructions", makeCtx, bottom)).toBe("bottom");
    expect(makeCtx).not.toHaveBeenCalled();

    const lower = vi.fn(async (_ctx, below: () => Promise<string>) => `lower(${await below()})`);
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: async (_ctx, below) => {
              const first = await below();
              const second = await below();
              return [...first, ...second];
            },
          },
          {
            instructions: async (_ctx, below) => {
              lower(_ctx, async () => "x");
              return [...(await below()), "mid"];
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);
    const parts = await runStage(stack, "instructions", makeCtx, async () => ["base"]);
    expect(parts).toEqual(["base", "mid", "base", "mid"]);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(makeCtx).toHaveBeenCalledTimes(1);
  });

  it("stops collecting lower harnesses after extends: false", () => {
    const stack = stackOf([
      { harness: defineHarness({ extends: false, instructions: "Only." }), label: "agent.ts" },
      { harness: defineHarness({ instructions: "Ignored." }), label: "ext.ts" },
    ]);
    expect(stack.naked).toBe(true);
    expect(stack.layers).toHaveLength(1);
  });

  it("keeps outer string instructions and value tools outside inner function layers", async () => {
    const seenByInner: { instructions?: readonly string[]; tools?: readonly string[] } = {};
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: "Outer.",
            tools: {
              outer_tool: defineTool({
                description: "Outer tool.",
                execute: async () => "ok",
                inputSchema: {},
              }),
            },
          },
          {
            instructions: async (_ctx, below) => {
              seenByInner.instructions = await below();
              return [];
            },
            tools: async (_ctx, below) => {
              seenByInner.tools = Object.keys(await below());
              return {};
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);

    const container = new ContextContainer();
    container.set(SessionIdKey, "s-test");
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s-test",
    } as never);
    enterSessionProjection(container, undefined);
    const draft = draftOf(contributionsOf(harnessDefinitions(stack), container, { history: [] }));
    expect(partsOf(await draft.system())).toEqual(["Outer."]);
    expect([...(await draft.tools()).entries.keys()]).toEqual(["outer_tool"]);
    expect(seenByInner).toEqual({ instructions: [], tools: [] });
  });
});

describe("sectionsOf", () => {
  it("preserves base and own slots across reorders and in-place own edits", () => {
    const original = [
      section("eve.instructions", "Base prompt", { order: 10, part: "base" }),
      section("eve.approvals", "Approval note", { order: 300, part: "own" }),
    ];

    const edited = sectionsOf(original, ["Base prompt", "Updated approval note"], "harness");
    expect(edited[0]?.part).toBe("base");
    expect(edited[1]?.part).toBe("own");
    expect(edited[1]?.key).toBe("eve.approvals");
    expect(edited[1]?.text).toBe("Updated approval note");

    const reordered = sectionsOf(original, ["Approval note", "Base prompt", "Added"], "harness");
    expect(reordered.map((entry) => [entry.part, entry.text])).toEqual([
      ["own", "Approval note"],
      ["base", "Base prompt"],
      ["base", "Added"],
    ]);
  });
});

describe("fromPublicTools", () => {
  const baseTable: ToolTable = {
    connections: [],
    entries: new Map([
      [
        "read",
        {
          definition: {
            description: "Read a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "read",
          },
          source: "eve.tools",
        },
      ],
      [
        "write",
        {
          definition: {
            description: "Write a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "write",
          },
          source: "eve.tools",
        },
      ],
    ]),
    skills: new Map(),
  };

  it("filters, updates description and deferred, and adds defineTool() entries", () => {
    const container = new ContextContainer();
    const current = toPublicTools(baseTable);
    const updated = fromPublicTools(
      baseTable,
      {
        read: { ...current.read!, deferred: true, description: "Read only." },
        extra: defineTool({
          description: "Extra tool.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
      "agent.ts",
      container,
    );

    expect([...updated.entries.keys()]).toEqual(["read", "extra"]);
    expect(updated.entries.get("read")?.definition.description).toBe("Read only.");
    expect(updated.entries.get("read")?.definition.deferred).toBe(true);
    expect(updated.entries.get("read")?.definition.version).toBeTypeOf("string");
    expect(updated.entries.get("extra")?.definition.description).toBe("Extra tool.");
    const firstVersion = updated.entries.get("extra")?.definition.version;
    expect(firstVersion).toBeTypeOf("string");

    const revised = fromPublicTools(
      baseTable,
      {
        extra: defineTool({
          description: "Changed extra tool.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
      "agent.ts",
      container,
    );
    expect(revised.entries.get("extra")?.definition.version).not.toBe(firstVersion);
  });

  it("rejects adding a defineTool() that collides with an existing tool name", () => {
    const container = new ContextContainer();
    expect(() =>
      fromPublicTools(
        baseTable,
        {
          write: defineTool({
            description: "Hijack write.",
            execute: async () => "hijacked",
            inputSchema: {},
          }),
        },
        "agent.ts",
        container,
      ),
    ).toThrow("collides with a tool from the layers below");
  });
});
