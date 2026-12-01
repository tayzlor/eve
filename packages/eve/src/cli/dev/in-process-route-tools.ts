import { join } from "node:path";
import { asSchema } from "ai";

import { withAgentApprovalOnEntries } from "#approval/agent.js";
import {
  describeCompiledAgent,
  type AgentDescription,
  type AgentToolDescription,
} from "#channel/agent-description.js";
import type { InvokeToolFn, InvokeToolOptions, InvokeToolResult } from "#channel/invoke-tool.js";
import { isAnonymousPrincipal } from "#channel/principal-identity.js";
import {
  comparePaths,
  createDiskSkillFileSource,
  readSkillFile,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { draftOf } from "#definitions/combine.js";
import { contributionsOf } from "#definitions/kernel.js";
import { resolveAgentApproval } from "#execution/effective-agent-config.js";
import { invokeTool as invokeCompiledTool } from "#execution/invoke-tool.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { ensureSandboxAccess } from "#execution/sandbox/ensure.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { deriveToolSessionId, validateToolSessionKey } from "#execution/tool-session/id.js";
import { AuthorizationHookKey, isAuthorizationSignal } from "#harness/authorization.js";
import { requireClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { ensureSessionProjection } from "#harness/session-machine/current.js";
import { checkToolCallInput, toolCallModelOutput } from "#harness/tool-call-io.js";
import { normalizeToolJsonOutput } from "#harness/tool-model-output.js";
import { decideApproval } from "#harness/tools.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { runtimeNodeId, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { toErrorMessage } from "#shared/errors.js";
import type { JsonObject } from "#shared/json.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { isToolSchema, serializeInputSchema, serializeOutputSchema } from "#tools/schema.js";

export interface InProcessRouteToolHandlers {
  readonly describe: () => Promise<AgentDescription>;
  readonly invokeTool: InvokeToolFn;
  readonly listSkillFiles: (skill: string) => Promise<readonly { path: string; size: number }[]>;
  readonly readSkill: (skill: string, path?: string) => Promise<Uint8Array>;
  readonly skillFiles?: SkillFileSource;
}

const EXCLUDED_TOOL_PREFIXES = ["eve__"];

function isDirectInvocableTool(tool: HarnessToolDefinition): boolean {
  if (tool.frameworkTool === true) return false;
  if (EXCLUDED_TOOL_PREFIXES.some((prefix) => tool.name.startsWith(prefix))) return false;
  if (tool.behavior?.handling !== undefined) return false;
  return typeof tool.execute === "function";
}

export function createInProcessRouteTools(input: {
  readonly agentRoot?: string;
  readonly getAgent: () => SessionAgent;
}): InProcessRouteToolHandlers {
  const skillFiles =
    input.agentRoot === undefined
      ? undefined
      : createDiskSkillFileSource(join(input.agentRoot, "skills"));

  async function evaluateDraft(container: ContextContainer) {
    const agent = input.getAgent();
    container.setVirtualContext(SessionAgentKey, agent);
    ensureSessionProjection(container, {});
    const definitions = (await agent.definitions()).filter(
      (definition) => !definition.id.startsWith("connection:"),
    );
    return {
      agent,
      draft: draftOf(
        contributionsOf(
          definitions,
          container,
          {
            step: {
              agentTools: new Map(),
              endsTurn: false,
              finalReplyOnly: false,
              session: { rootSessionId: container.get(SessionIdKey) ?? "describe" },
            },
          },
          "evaluate",
        ),
      ),
    };
  }

  async function describe(): Promise<AgentDescription> {
    const currentAgent = input.getAgent();
    if (currentAgent.compiled !== undefined) {
      const manifest = await loadCompiledManifest({
        compiledArtifactsSource: currentAgent.compiled.compiledArtifactsSource,
      });
      return describeCompiledAgent(manifest);
    }
    const container = new ContextContainer();
    container.set(SessionIdKey, "describe");
    const { agent, draft } = await evaluateDraft(container);
    const toolTable = await draft.tools();
    const tools: AgentToolDescription[] = [];
    for (const { definition: tool } of toolTable.entries.values()) {
      if (!isDirectInvocableTool(tool)) continue;
      const inputSchema = isToolSchema(tool.inputSchema)
        ? serializeInputSchema(tool.inputSchema)
        : await asSchema(tool.inputSchema).jsonSchema;
      const outputSchema =
        tool.outputSchema === undefined
          ? undefined
          : isToolSchema(tool.outputSchema)
            ? serializeOutputSchema(tool.outputSchema)
            : await asSchema(tool.outputSchema).jsonSchema;
      tools.push({
        approval: tool.approval !== undefined,
        description: tool.description,
        inputSchema: inputSchema as JsonObject,
        ...(outputSchema !== undefined && { outputSchema: outputSchema as JsonObject }),
        name: tool.name,
      });
    }
    tools.sort((a, b) => comparePaths(a.name, b.name));
    const skills = [...toolTable.skills.values()]
      .map((skill) => ({ description: skill.description, name: skill.name }))
      .sort((a, b) => comparePaths(a.name, b.name));
    return {
      ...(agent.description !== undefined && { description: agent.description }),
      name: agent.name ?? agent.id,
      skills,
      tools,
    };
  }

  async function assertSkill(skill: string): Promise<void> {
    const desc = await describe();
    if (!desc.skills.some((entry) => entry.name === skill)) {
      throw new SkillReadError("unknown-skill", `Unknown skill "${skill}".`);
    }
  }

  async function invokeTool(
    name: string,
    toolInput: unknown,
    options: InvokeToolOptions,
  ): Promise<InvokeToolResult> {
    const currentAgent = input.getAgent();
    if (currentAgent.compiled !== undefined) {
      const bundle = currentAgent.compiled;
      await currentAgent.sandbox();
      const manifest = await loadCompiledManifest({
        compiledArtifactsSource: bundle.compiledArtifactsSource,
      });
      const node = bundle.graph.root;
      const tools = withAgentApprovalOnEntries(
        createNodeHarnessTools({ node }),
        resolveAgentApproval(bundle),
      );
      return await invokeCompiledTool(
        {
          agentName: currentAgent.name ?? currentAgent.id,
          bundle,
          callbackBaseUrl: process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000",
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          manifest,
          nodeId: node.nodeId,
          sandboxRegistry: node.sandboxRegistry,
          tools,
        },
        name,
        toolInput,
        options,
      );
    }
    if (options.key !== undefined) {
      if (isAnonymousPrincipal(options.auth)) {
        return { outcome: "rejected", reason: "anonymous-keyed-session" };
      }
      validateToolSessionKey(options.key);
    }
    const callId = createUlid();
    const initiator = options.initiator ?? options.auth;
    const sessionId =
      options.key !== undefined
        ? deriveToolSessionId({
            current: options.auth,
            forwardedBy: options.forwardedBy,
            key: options.key,
          })
        : `tool_${callId}`;
    const container = new ContextContainer();
    container.set(AuthKey, options.auth);
    container.set(InitiatorAuthKey, initiator);
    container.set(SessionIdKey, sessionId);
    container.setVirtualContext(SessionKey, {
      auth: { current: options.auth, initiator },
      sessionId,
      turn: { id: callId, sequence: 0 },
    });
    container.setVirtualContext(AuthorizationHookKey, `invoke-tool:${callId}`);
    const { agent, draft } = await evaluateDraft(container);
    const toolTable = await draft.tools();
    const tool = toolTable.entries.get(name)?.definition;
    if (tool === undefined || !isDirectInvocableTool(tool) || tool.execute === undefined) {
      return {
        error: { code: "UNKNOWN_TOOL", message: `Unknown tool "${name}".` },
        outcome: "failed",
      };
    }
    const checked = await checkToolCallInput(tool, toolInput, callId);
    if (checked.kind === "invalid") {
      return {
        error: { code: "INVALID_INPUT", message: checked.message },
        outcome: "failed",
      };
    }
    if (checked.kind === "threw") {
      return {
        error: { code: "INVALID_INPUT", message: toErrorMessage(checked.error) },
        outcome: "failed",
      };
    }
    const agentSandbox = await agent.sandbox();
    const sandboxAccess =
      agentSandbox === undefined
        ? undefined
        : await ensureSandboxAccess({
            ...agentSandbox.template,
            nodeId: runtimeNodeId(agent),
            ownsSandbox: options.key === undefined,
            registry: agentSandbox.registry,
            sessionId,
            shutdownTracking: options.key === undefined ? undefined : "call",
            state: null,
          });
    if (sandboxAccess !== undefined) {
      container.setVirtualContext(SandboxKey, sandboxAccess);
    }
    const signal = options.signal ?? new AbortController().signal;
    try {
      return await contextStorage.run(container, async (): Promise<InvokeToolResult> => {
        const approval = await decideApproval(tool, {
          abortSignal: signal,
          callId,
          input: checked.value,
        });
        if (approval.denied) {
          return {
            cause: { policy: "approval" },
            outcome: "rejected",
            reason: approval.reason ?? `The tool "${name}" was denied by its approval policy.`,
          };
        }
        if (approval.clearance === undefined) {
          return { outcome: "rejected", reason: "approval-required" };
        }
        requireClearance(approval.clearance, callId);
        try {
          const raw = await tool.execute!(checked.value, {
            abortSignal: signal,
            messages: [],
            toolCallId: callId,
          });
          if (isAuthorizationSignal(raw)) {
            return {
              connections: raw.challenges.map((challenge) => challenge.name),
              outcome: "rejected",
              reason: "sign-in-required",
            };
          }
          const output = normalizeToolJsonOutput({
            boundary: "execute",
            output: raw,
            toolCallId: callId,
            toolName: name,
          });
          const modelOutput = (await toolCallModelOutput(tool, output, callId, {
            sandboxOutlivesCall: options.key !== undefined,
          })) as ToolModelOutput;
          return { modelOutput, outcome: "completed", output };
        } catch (error) {
          return {
            error: { code: "TOOL_FAILED", message: toErrorMessage(error) },
            outcome: "failed",
          };
        }
      });
    } finally {
      if (sandboxAccess !== undefined) {
        if (options.key !== undefined) {
          await sandboxAccess.release().catch(() => undefined);
        } else {
          await sandboxAccess.end("completed").catch(() => undefined);
        }
      }
    }
  }

  return {
    describe,
    invokeTool,
    skillFiles,
    async listSkillFiles(skill) {
      await assertSkill(skill);
      if (skillFiles === undefined) return [];
      return [...(await skillFiles.listFiles(skill))];
    },
    async readSkill(skill, path) {
      await assertSkill(skill);
      if (skillFiles === undefined) {
        throw new SkillReadError("unavailable", `Skill files for "${skill}" are unavailable.`);
      }
      return await readSkillFile({ path, skill, source: skillFiles });
    },
  };
}
