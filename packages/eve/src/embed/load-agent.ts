import { dirname, join } from "node:path";

import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import { compileAgentInWorkspace } from "#compiler/compile-agent.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { subagentDefinitionOf } from "#definitions/delegation.js";
import { agentActionInput } from "#execution/agent-sessions/target.js";
import { registerCodeWorkflow, type WorkflowFunction } from "#execution/in-process/runs.js";
import { prewarmAppSandboxes } from "#execution/sandbox/prewarm.js";
import { loadCompiledModuleMapFromAuthoredSource } from "#internal/authored-module-map-loader.js";
import { holdSessionAgent } from "#runtime/sessions/session-agent.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { loadModelMetadata } from "#runtime/loaders/model-metadata.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { CodeSandbox } from "#runtime/sandbox/code-sandbox.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { sha256Hex } from "#shared/digest.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly sandbox?: CodeSandbox;
  readonly extraSubagents?: Readonly<Record<string, SessionAgent>>;
  readonly cacheBust?: string;
  readonly version?: string;
}

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const generationKey = sha256Hex(`${agentRoot}:${options.cacheBust ?? "0"}`).slice(0, 12);
  const snapshotRoot = join(appRoot, ".eve", "in-process", generationKey);
  const artifactRoot = join(snapshotRoot, ".eve");
  const inProcessCompileKey = Symbol.for("eve.in-process-compile");
  const prevInProcessCompile = (globalThis as Record<PropertyKey, unknown>)[inProcessCompileKey];
  (globalThis as Record<PropertyKey, unknown>)[inProcessCompileKey] = true;
  let compileResult: Awaited<ReturnType<typeof compileAgentInWorkspace>>["compileResult"];
  let moduleGraph: Awaited<ReturnType<typeof compileAgentInWorkspace>>["moduleGraph"];
  let compiledArtifactsSource: ReturnType<typeof createDiskRuntimeCompiledArtifactsSource>;
  let moduleMap: CompiledModuleMap;
  try {
    ({ compileResult, moduleGraph } = await compileAgentInWorkspace({
      artifactLocations: {
        publishedRoot: artifactRoot,
        writeRoot: artifactRoot,
      },
      developmentExtensions: options.developmentExtensions,
      startPath: agentRoot,
    }));
    compiledArtifactsSource = createDiskRuntimeCompiledArtifactsSource(snapshotRoot, {
      sandboxAppRoot: appRoot,
    });
    moduleMap = await loadCompiledModuleMapFromAuthoredSource({
      authoredAppRoot: appRoot,
      compiledArtifactsSource,
      moduleGraph,
    });
  } finally {
    if (prevInProcessCompile === undefined) {
      delete (globalThis as Record<PropertyKey, unknown>)[inProcessCompileKey];
    } else {
      (globalThis as Record<PropertyKey, unknown>)[inProcessCompileKey] = prevInProcessCompile;
    }
  }
  const graph = await resolveRuntimeAgentGraph({
    manifest: compileResult.manifest,
    moduleMap,
  });

  registerGraphWorkflowTools(graph, moduleMap);

  let cachedModelMetadata: Promise<ModelMetadata> | undefined;
  const loadMetadata = (): Promise<ModelMetadata> => {
    cachedModelMetadata ??= loadModelMetadata(compiledArtifactsSource).catch((error: unknown) => {
      cachedModelMetadata = undefined;
      throw error;
    });
    return cachedModelMetadata;
  };

  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(graph),
    }),
    compiledArtifactsSource,
    graph,
    modelMetadata: loadMetadata,
    moduleMap,
    resolvedAgent: graph.root.agent,
    subagentRegistry: graph.root.subagentRegistry,
    toolRegistry: graph.root.toolRegistry,
    turnAgent: graph.root.turnAgent,
  };

  const baseAgent = fromCompiledBundle(bundle);
  let prewarmPromise: Promise<void> | undefined;
  const ensurePrewarmed = (): Promise<void> => {
    if (prewarmPromise === undefined) {
      prewarmPromise = prewarmAppSandboxes({
        appRoot,
        compiledArtifactsSource,
        loadAgentGraph: async () => graph,
        moduleGraph,
      }).catch((error: unknown) => {
        prewarmPromise = undefined;
        throw error;
      });
    }
    return prewarmPromise;
  };

  const hasAuthoredSandbox =
    compileResult.manifest.sandbox !== undefined &&
    !compileResult.manifest.sandbox.sourceId.startsWith("eve:") &&
    !compileResult.manifest.sandbox.sourceId.startsWith("framework:") &&
    compileResult.manifest.sandbox.logicalPath !== "default-sandbox.ts" &&
    graph.root.sandboxRegistry.sandbox?.definition.sourceKind === "module" &&
    !graph.root.sandboxRegistry.sandbox.definition.sourceId.startsWith("framework:");
  const extraSubagentEntries = Object.entries(options.extraSubagents ?? {});
  const extraSubagentDefs = extraSubagentEntries.map(([name, subagent]) =>
    subagentDefinitionOf(name, subagent),
  );
  const extraSubagentMap = new Map(extraSubagentEntries);

  const wrappedAgent: SessionAgent = {
    ...baseAgent,
    reference: { id: baseAgent.id, kind: "runtime" },
    async definitions() {
      const defs = await baseAgent.definitions();
      return extraSubagentDefs.length === 0 ? defs : [...defs, ...extraSubagentDefs];
    },
    roster(dynamicSelections) {
      const baseRoster = baseAgent.roster(dynamicSelections);
      return {
        ...baseRoster,
        childRuntime(target, runtimeOverrides) {
          const extra = extraSubagentMap.get(target.action.name);
          if (extra !== undefined) return { agent: extra };
          if (target.source.type === "runtime" && runtimeOverrides?.model === undefined) {
            return { agent: wrappedAgent };
          }
          const nodeId = target.action.nodeId;
          const node =
            nodeId === ROOT_COMPILED_AGENT_NODE_ID ? graph.root : graph.nodesByNodeId.get(nodeId);
          if (node !== undefined) {
            const subBundle: CompiledRuntimeAgentBundle = {
              ...bundle,
              graph: { ...bundle.graph, root: node },
              nodeId: nodeId === ROOT_COMPILED_AGENT_NODE_ID ? undefined : nodeId,
              resolvedAgent: node.agent,
              subagentRegistry: node.subagentRegistry,
              toolRegistry: node.toolRegistry,
              turnAgent:
                runtimeOverrides?.model !== undefined
                  ? {
                      id: node.turnAgent.id,
                      ...(node.turnAgent.nodeId !== undefined && { nodeId: node.turnAgent.nodeId }),
                      ...(node.turnAgent.compactionModel !== undefined && {
                        compactionModel: node.turnAgent.compactionModel,
                      }),
                      ...(node.turnAgent.reasoning !== undefined && {
                        reasoning: node.turnAgent.reasoning,
                      }),
                      model: runtimeOverrides.model,
                      tools: node.turnAgent.tools,
                      workspaceSpec: node.turnAgent.workspaceSpec,
                    }
                  : node.turnAgent,
            };
            const subAgent = fromCompiledBundle(subBundle);
            const wrappedSubAgent: SessionAgent = {
              ...subAgent,
              reference: { id: `${baseAgent.id}:${nodeId}`, kind: "runtime" },
              async sandbox() {
                await ensurePrewarmed();
                return {
                  registry: node.sandboxRegistry,
                  template: { compiledArtifactsSource },
                };
              },
            };
            holdSessionAgent(wrappedSubAgent);
            return {
              agent: wrappedSubAgent,
              ...(runtimeOverrides !== undefined && {
                agentSessionRuntimeOverrides: runtimeOverrides,
              }),
              ...(target.dynamicSubagentAgentConfig !== undefined && {
                dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
              }),
            };
          }
          return baseRoster.childRuntime(target, runtimeOverrides);
        },
        resolveAction(callId, input) {
          const extra = extraSubagentMap.get(input.target);
          if (extra !== undefined) {
            return {
              callId,
              description: extra.description ?? input.target,
              input: agentActionInput(input),
              kind: "subagent-call",
              name: input.target,
              nodeId: `subagent:${input.target}`,
              subagentName: input.target,
            };
          }
          return baseRoster.resolveAction(callId, input);
        },
        startTarget(action, isRootSession) {
          if (action.kind === "subagent-call" && extraSubagentMap.has(action.subagentName)) {
            const extra = extraSubagentMap.get(action.subagentName)!;
            return {
              action,
              kind: "local",
              source: { description: extra.description ?? action.subagentName, type: "local" },
            };
          }
          return baseRoster.startTarget(action, isRootSession);
        },
      };
    },
    async sandbox() {
      if (!hasAuthoredSandbox && options.sandbox !== undefined) {
        return {
          registry: options.sandbox.registry,
          template: {
            appRoot: options.sandbox.appRoot,
            preparedArtifact: options.sandbox.preparedArtifact,
          },
        };
      }
      await ensurePrewarmed();
      return await baseAgent.sandbox();
    },
  };

  return wrappedAgent;
}

function collectResolvedChannels(graph: ResolvedAgentGraphBundle) {
  const seen = new Set<string>();
  const channels = [];
  for (const node of [graph.root, ...graph.nodesByNodeId.values()]) {
    for (const channel of node.agent.channels) {
      if (seen.has(channel.name)) continue;
      seen.add(channel.name);
      channels.push(channel);
    }
  }
  return channels;
}

function registerGraphWorkflowTools(
  graph: ResolvedAgentGraphBundle,
  moduleMap: CompiledModuleMap,
): void {
  const entries: readonly {
    readonly nodeId: string;
    readonly node: ResolvedAgentGraphBundle["root"];
  }[] = [
    { node: graph.root, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...graph.nodesByNodeId.entries()].map(([nodeId, node]) => ({ node, nodeId })),
  ];
  for (const { node, nodeId } of entries) {
    const scope = moduleMap.nodes[nodeId];
    const modules = scope?.modules ?? {};
    for (const entry of node.toolRegistry.toolsByName.values()) {
      const handling = entry.prepared.behavior?.handling;
      if (handling?.kind !== "dispatch" || handling.target.kind !== "workflow-tool-call") {
        continue;
      }
      const { entryPoint, workflowId } = handling.target;
      const mod = modules[entry.prepared.sourceId];
      const definition = mod?.default ?? entry.definition;
      if (!isWorkflowToolDefinition(definition)) continue;
      const fn = Reflect.get(definition, entryPoint);
      if (typeof fn === "function") {
        registerCodeWorkflow(workflowId, fn as WorkflowFunction);
      }
    }
    for (const resolver of node.agent.definitions) {
      if (resolver.kind !== "tool") continue;
      const candidate = resolver.evaluate;
      if (isWorkflowToolDefinition(candidate)) {
        const [entryPoint] = readWorkflowToolEntryPoints(candidate);
        const fn = entryPoint === undefined ? undefined : Reflect.get(candidate, entryPoint);
        if (typeof fn === "function") {
          const workflowId = Reflect.get(fn, "workflowId");
          if (typeof workflowId === "string") {
            registerCodeWorkflow(workflowId, fn as WorkflowFunction);
          }
        }
      }
    }
  }
}
