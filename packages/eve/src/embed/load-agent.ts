import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type DevelopmentExtensionSelection,
  prepareDevelopmentExtensions,
} from "#compiler/development-extensions.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { DEFAULT_AGENT_MODEL_ID } from "#shared/default-agent-model.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import {
  type CodeAgentDefinition,
  defineAgent as defineCodeAgent,
} from "#definitions/code-agent.js";
import { connectionDefinition } from "#definitions/connections.js";
import { eve } from "#definitions/defaults.js";
import {
  dynamicSubagentDefinitionOf,
  hiddenSubagentDefinitionOf,
  remoteSubagentDefinitionOf,
  subagentDefinitionOf,
  subagentNodeId,
} from "#definitions/delegation.js";
import { hookDefinition } from "#definitions/hooks.js";
import { instructionsDefinition, type StaticInstruction } from "#definitions/instructions.js";
import { skillDefinition } from "#definitions/skills.js";
import { toolsDefinition } from "#definitions/tools.js";
import { readMountedExtensionConfig } from "#public/definitions/extension.js";
import { ActiveExtensionMountIdKey } from "#public/definitions/state.js";
import { defineSkill } from "#public/skills/index.js";
import type { Definition } from "#definitions/definition.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { type AgentSourceManifest, type MemorySourceRef, sourcesOf } from "#discover/manifest.js";
import { type DynamicContext, dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import {
  createBundledModuleLoader,
  importReloadableModule,
  type BundledModuleLoader,
} from "#embed/import-ts-module.js";
import { registerCodeWorkflow, type WorkflowFunction } from "#execution/in-process/runs.js";
import { memoryDefinition, memoryToolsDefinition } from "#memory/definition.js";
import { type AgentDefinition, isDefinedAgent } from "#public/definitions/agent.js";
import type { SandboxSelector } from "#public/definitions/sandbox.js";
import type { SkillDefinition } from "#public/definitions/skill.js";
import type { MemoryDefinition } from "#public/memory/index.js";
import {
  codeSandbox,
  type CodeSandbox,
  type CodeSandboxEnvironment,
} from "#runtime/sandbox/code-sandbox.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { ResolvedHookDefinition, ResolvedMemoryDefinition } from "#runtime/types.js";
import type {
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
} from "#shared/agent-definition.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import type { ToolDefinition } from "#tools/definition.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

const ActiveExtensionConfigKey = new ContextKey<Record<string, unknown>>(
  "eve.active-extension-config",
);
(globalThis as Record<PropertyKey, unknown>)[Symbol.for("eve.read-active-extension-config")] = () =>
  contextStorage.getStore()?.get(ActiveExtensionConfigKey);

// oxlint-disable-next-line typescript/no-explicit-any -- any tool, whatever its input and output.
type AnyTool = ToolDefinition<any, any>;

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
  const { diagnostics, manifest: discovered } = await discoverAgent({ agentRoot, appRoot });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `The agent at ${agentRoot} has errors: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
  const manifest =
    options.developmentExtensions !== undefined
      ? (
          await prepareDevelopmentExtensions({
            diagnostics: [],
            manifest: discovered,
            nodeId: ROOT_COMPILED_AGENT_NODE_ID,
            selection: options.developmentExtensions,
          })
        ).manifest
      : discovered;
  return await agentOf(manifest, { isRoot: true, name: manifest.agentId }, { ...options, appRoot });
}

async function agentOf(
  manifest: AgentSourceManifest,
  identity: { readonly isRoot: boolean; readonly name: string; readonly nodeId?: string },
  options: LoadAgentOptions & { readonly appRoot: string },
): Promise<SessionAgent> {
  refuseWhatNeedsABuild(manifest);
  const loadedConfig = await configOf(manifest, options.appRoot, options.cacheBust);
  if (loadedConfig.kind === "dynamic" && identity.isRoot) {
    throw new Error(
      `${where(manifest)}: ${manifest.configModule?.logicalPath ?? "agent.ts"} must export defineAgent({ ... }) for the root agent.`,
    );
  }
  const config = loadedConfig.kind === "static" ? loadedConfig.config : undefined;
  if (
    config?.tool !== undefined &&
    config.tool !== true &&
    config.tool !== false &&
    config.tool !== "deferred"
  ) {
    throw new Error(
      `${where(manifest)}: "tool: ${JSON.stringify(config.tool)}" needs the agent's build: an agent defined in code exposes each subagent as a tool.`,
    );
  }
  const mountConfigs = new Map<string, Record<string, unknown>>();
  for (const extension of manifest.extensions) {
    const mounted = await importExport(manifest, extension, options.appRoot, options.cacheBust);
    const mountConfig = readMountedExtensionConfig(mounted);
    if (mountConfig !== undefined) {
      const extKey =
        /^extensions\/([^/]+)\/extension\.[^/]+$/.exec(extension.logicalPath)?.[1] ??
        slugOf(extension);
      mountConfigs.set(extKey, mountConfig);
    }
  }
  const scopedSources: readonly {
    readonly config?: Record<string, unknown>;
    readonly manifest: AgentSourceManifest;
    readonly namespace?: string;
  }[] = [
    ...manifest.resolvedExtensions.flatMap((mount) => {
      const mountConfig = mountConfigs.get(mount.namespace);
      return [
        { config: mountConfig, manifest: mount.manifest, namespace: mount.namespace },
        ...(mount.overrides !== undefined
          ? [{ config: mountConfig, manifest: mount.overrides, namespace: mount.namespace }]
          : []),
      ];
    }),
    { manifest },
  ];
  const sources = scopedSources.map((entry) => entry.manifest);
  const { dynamicDefinitions: instructionDefinitions, staticInstructions } =
    await loadAllInstructions(sources, options.appRoot, options.cacheBust);
  const subagents: Record<string, SessionAgent> = {
    ...(identity.isRoot ? options.extraSubagents : undefined),
  };
  const dynamicSubagentDefinitions: Definition[] = [];
  for (const { manifest: sourceManifest, namespace } of scopedSources) {
    for (const subagent of sourceManifest.subagents) {
      const subagentName = namespaced(namespace, subagent.subagentId);
      const loadedSubagent = await loadSubagent(subagent.manifest, subagentName, options);
      if (loadedSubagent.kind === "remote") {
        dynamicSubagentDefinitions.push(
          remoteSubagentDefinitionOf(subagentName, loadedSubagent.remote, {
            deferred: loadedSubagent.toolMode === "deferred",
            hidden: loadedSubagent.toolMode === "hidden",
          }),
        );
      } else if (loadedSubagent.kind === "static") {
        if (loadedSubagent.toolMode === "hidden") {
          dynamicSubagentDefinitions.push(
            hiddenSubagentDefinitionOf(subagentName, loadedSubagent.agent),
          );
        } else if (loadedSubagent.toolMode === "deferred") {
          dynamicSubagentDefinitions.push(
            subagentDefinitionOf(subagentName, loadedSubagent.agent, { deferred: true }),
          );
        } else {
          subagents[subagentName] = loadedSubagent.agent;
        }
      } else {
        dynamicSubagentDefinitions.push(
          dynamicSubagentDefinitionOf(subagentName, loadedSubagent.agent, loadedSubagent.evaluate),
        );
      }
    }
  }
  const moduleEntries = [
    ...sourcesOf(manifest, "sandbox").map((s) => join(manifest.agentRoot, s.logicalPath)),
    ...sourcesOf(manifest, "tool").map((s) => join(manifest.agentRoot, s.logicalPath)),
    ...sourcesOf(manifest, "hook").map((s) => join(manifest.agentRoot, s.logicalPath)),
  ];
  const hasSandbox =
    sourcesOf(manifest, "sandbox").length > 0 &&
    !manifest.agentRoot.includes("/node_modules/") &&
    !manifest.agentRoot.includes("\\node_modules\\");
  const sharedLoader: BundledModuleLoader | undefined = hasSandbox
    ? createBundledModuleLoader({
        appRoot: options.appRoot,
        cacheBust: options.cacheBust ?? "init",
        entryPaths: moduleEntries,
      })
    : undefined;
  const hooks = (
    await Promise.all(
      sources.map((sourceManifest) =>
        loadHooks(sourceManifest, options.appRoot, options.cacheBust, sharedLoader),
      ),
    )
  ).flat();
  const memory = (
    await Promise.all(
      sources.map((sourceManifest) =>
        loadMemory(sourceManifest, options.appRoot, options.cacheBust),
      ),
    )
  ).flat();
  const resolvedSandbox =
    (await loadCustomSandbox(
      sources,
      options.appRoot,
      options.cacheBust,
      !identity.isRoot,
      sharedLoader,
    )) ?? (identity.isRoot ? options.sandbox : undefined);
  const staticModel = loadedConfig.kind === "static" ? loadedConfig.config.model : undefined;
  const model: CodeAgentDefinition["model"] =
    loadedConfig.kind === "dynamic"
      ? DEFAULT_AGENT_MODEL_ID
      : isDynamicSentinel(staticModel)
        ? (ctx) => dynamicEvaluate(staticModel)(ctx) as Promise<PublicAgentDynamicModelResult>
        : staticModelResultOf(staticModel, config);
  const defaultDefinitions =
    config?.defaultTools === false
      ? []
      : eve.defaults({
          sandbox: resolvedSandbox,
          without: identity.isRoot && config?.tool !== false ? [] : ["agent"],
        });
  const connections: Record<string, (ctx: DynamicContext) => Promise<unknown>> = {};
  const skills: Record<
    string,
    SkillDefinition | ((ctx: DynamicContext) => Promise<SkillDefinition | null>)
  > = {};
  const tools: Record<string, (ctx: DynamicContext) => Promise<AnyTool | null>> = {};
  const extensionDefinitions: Definition[] = [];
  const withMountScope = async <T>(
    mountId: string | undefined,
    mountConfig: Record<string, unknown> | undefined,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    if (mountId === undefined && mountConfig === undefined) return await fn();
    const current = contextStorage.getStore();
    if (current !== undefined) {
      const scoped = new Proxy(current, {
        get(target, prop, receiver) {
          if (prop === "get") {
            return (key: unknown) => {
              if (key === ActiveExtensionConfigKey && mountConfig !== undefined) return mountConfig;
              if (key === ActiveExtensionMountIdKey && mountId !== undefined) return mountId;
              return target.get(key as never);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return await contextStorage.run(scoped, fn);
    }
    const container = new ContextContainer();
    if (mountConfig !== undefined)
      container.setVirtualContext(ActiveExtensionConfigKey, mountConfig);
    if (mountId !== undefined) container.setVirtualContext(ActiveExtensionMountIdKey, mountId);
    return await contextStorage.run(container, fn);
  };
  const wrapToolWithMountScope = (
    tool: AnyTool | null,
    mountId: string | undefined,
    mountConfig: Record<string, unknown> | undefined,
  ): AnyTool | null => {
    if (tool === null || (mountId === undefined && mountConfig === undefined)) return tool;
    if (typeof tool === "object" && "execute" in tool && typeof tool.execute === "function") {
      const originalExecute = tool.execute;
      return {
        ...tool,
        execute: (...args: unknown[]) =>
          withMountScope(mountId, mountConfig, () =>
            (originalExecute as (...a: unknown[]) => unknown)(...args),
          ),
      };
    }
    return tool;
  };
  for (const { config: mountConfig, manifest: sourceManifest, namespace } of scopedSources) {
    const extCacheBust =
      namespace === undefined
        ? options.cacheBust
        : `${options.cacheBust ?? "init"}:ext:${namespace}`;
    for (const source of sourcesOf(sourceManifest, "connection")) {
      const evaluate = lazy<unknown>(sourceManifest, source, options.appRoot, extCacheBust);
      if (namespace !== undefined) {
        extensionDefinitions.push(
          connectionDefinition({
            evaluate: (ctx) => withMountScope(namespace, mountConfig, () => evaluate(ctx)),
            extensionNamespace: namespace,
            kind: "connection",
            logicalPath: source.logicalPath,
            slug: namespaced(namespace, source.connectionName),
            sourceId: source.sourceId,
            sourceKind: "module",
          }),
        );
      } else {
        connections[source.connectionName] = evaluate;
      }
    }
    for (const source of sourcesOf(sourceManifest, "skill")) {
      if (namespace !== undefined) {
        const slug =
          source.sourceKind === "markdown" || source.sourceKind === "module"
            ? slugOf(source)
            : source.name;
        const evaluate =
          source.sourceKind === "markdown"
            ? async () => defineSkill({ ...source.definition })
            : source.sourceKind === "module"
              ? async (ctx: DynamicContext) => {
                  const value = await withMountScope(namespace, mountConfig, () =>
                    lazy<unknown>(sourceManifest, source, options.appRoot, extCacheBust)(ctx),
                  );
                  if (value === null || value === undefined) return null;
                  return typeof value === "object" && "content" in value
                    ? defineSkill({ ...(value as SkillDefinition) })
                    : value;
                }
              : async () =>
                  defineSkill({
                    content: source.content,
                    deferred: source.deferred,
                    description: source.description,
                  });
        extensionDefinitions.push(
          skillDefinition({
            evaluate,
            extensionNamespace: namespace,
            kind: "skill",
            logicalPath: source.logicalPath,
            slug: namespaced(namespace, slug),
            sourceId: source.sourceId,
            sourceKind: "module",
          }),
        );
      } else if (source.sourceKind === "markdown") {
        skills[slugOf(source)] = source.definition;
      } else if (source.sourceKind === "module") {
        skills[slugOf(source)] = lazy<SkillDefinition | null>(
          sourceManifest,
          source,
          options.appRoot,
          options.cacheBust,
        );
      } else {
        skills[source.name] = {
          content: source.content,
          deferred: source.deferred,
          description: source.description,
        };
      }
    }
    for (const source of sourcesOf(sourceManifest, "tool")) {
      const evaluate = lazyTool(
        sourceManifest,
        source,
        options.appRoot,
        extCacheBust,
        namespace === undefined ? sharedLoader : undefined,
      );
      if (namespace !== undefined) {
        extensionDefinitions.push(
          toolsDefinition(
            {
              allowFrameworkTool: true,
              extensionNamespace: namespace,
              logicalPath: source.logicalPath,
              slug: namespaced(namespace, toolSlugOf(source)),
            },
            async (ctx) => {
              const value = await withMountScope(namespace, mountConfig, () => evaluate(ctx));
              if (value === null || value === undefined) return null;
              if (
                typeof value === "object" &&
                !("execute" in value) &&
                !isWorkflowToolDefinition(value)
              ) {
                return Object.fromEntries(
                  Object.entries(value as Record<string, AnyTool | null>).map(([k, v]) => [
                    k,
                    wrapToolWithMountScope(v, namespace, mountConfig),
                  ]),
                );
              }
              return wrapToolWithMountScope(value, namespace, mountConfig);
            },
          ),
        );
      } else {
        tools[toolSlugOf(source)] = evaluate;
      }
    }
  }
  const definition: CodeAgentDefinition = {
    compaction: config?.compaction,
    connections,
    definitions: [
      ...defaultDefinitions,
      ...instructionDefinitions,
      ...dynamicSubagentDefinitions,
      ...extensionDefinitions,
    ],
    description: config?.description,
    files:
      hooks.length === 0 && memory.length === 0
        ? undefined
        : {
            dynamicSubagents: [],
            hooks,
            memory,
            scheduleTools: [],
          },
    limits:
      config?.limits === undefined
        ? undefined
        : {
            sessionTimeoutMs: config.limits.sessionTimeoutMs,
            sessionUsage: config.limits.sessionUsage,
          },
    model,
    modelCallsPerStep: config?.experimental?.workflow?.modelCallsPerStep,
    name: identity.name,
    nodeId: identity.nodeId,
    reasoning: config?.reasoning,
    retention: config?.experimental?.workflow?.retention,
    sandbox: resolvedSandbox,
    skills,
    staticInstructions: staticInstructions.length === 0 ? undefined : staticInstructions,
    subagents,
    tools,
    version: options.version,
  };
  return defineCodeAgent(definition);
}

function refuseWhatNeedsABuild(manifest: AgentSourceManifest): void {
  if (manifest.extensions.length > manifest.resolvedExtensions.length) {
    throw new Error(
      `${where(manifest)}: extensions need the agent's build (eve build): they mount compiled packages.`,
    );
  }
}

async function loadHooks(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
  bundledLoader?: BundledModuleLoader,
) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "hook")) {
    const value = await importExport(manifest, source, appRoot, cacheBust, bundledLoader);
    if (value === null || value === undefined || typeof value !== "object") continue;
    const events =
      "events" in value && typeof value.events === "object" && value.events !== null
        ? (value.events as ResolvedHookDefinition["events"])
        : (value as ResolvedHookDefinition["events"]);
    definitions.push(
      hookDefinition({
        events,
        logicalPath: source.logicalPath,
        slug: slugOf(source),
        sourceId: source.sourceId,
        sourceKind: "module",
      }),
    );
  }
  return definitions;
}

async function loadMemory(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
) {
  const definitions = [];
  for (const source of sourcesOf(manifest, "memory") as readonly MemorySourceRef[]) {
    const value = (await importExport(manifest, source, appRoot, cacheBust)) as
      | MemoryDefinition
      | undefined;
    if (value === null || value === undefined || typeof value !== "object") continue;
    const resolved: ResolvedMemoryDefinition = {
      ...source,
      ...value,
      offersTools: true,
      slot: source.slot,
    };
    definitions.push(memoryDefinition(resolved));
    definitions.push(memoryToolsDefinition(resolved));
  }
  return definitions;
}

async function loadCustomSandbox(
  sources: readonly AgentSourceManifest[],
  appRoot: string,
  cacheBust: string | undefined,
  allowParentInheritance: boolean,
  bundledLoader?: BundledModuleLoader,
): Promise<CodeSandbox | undefined> {
  let matched:
    | {
        readonly manifest: AgentSourceManifest;
        readonly source: ReturnType<typeof sourcesOf<"sandbox">>[number];
      }
    | undefined;
  for (const sourceManifest of sources) {
    const found = sourcesOf(sourceManifest, "sandbox")[0];
    if (found !== undefined) {
      matched = { manifest: sourceManifest, source: found };
      break;
    }
  }
  if (matched === undefined) return undefined;
  const { manifest, source } = matched;
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const namespace =
    (await bundledLoader?.load(entryPath)) ??
    (cacheBust === undefined
      ? ((await import(pathToFileURL(entryPath).href)) as Record<string, unknown>)
      : await importReloadableModule({ appRoot, cacheBust, entryPath }));
  const selector = namespace.default as (SandboxSelector & Record<symbol, unknown>) | undefined;
  const environment = namespace.environment as CodeSandboxEnvironment | undefined;
  if (
    allowParentInheritance &&
    (selector === undefined ||
      Symbol.for("eve.sandbox-parent-definition") in Object(selector) ||
      environment === undefined)
  ) {
    return undefined;
  }
  if (selector === undefined || environment === undefined) {
    throw new Error(
      `${where(manifest)}: ${source.logicalPath} needs the agent's build (eve build): only independent sandboxes with an exported environment can load without a build.`,
    );
  }
  const rootManifest = sources.at(-1)!;
  const workspaceEntries = rootManifest.sandboxWorkspaces.map((entry) => entry.logicalPath);
  const workspace = await collectDirectoryFiles(
    join(rootManifest.agentRoot, "sandbox", "workspace"),
  );
  const skills = (await Promise.all(sources.map(collectManifestSkillFiles))).flat();
  return codeSandbox(environment, {
    appRoot,
    resources: {
      ...(skills.length > 0 && { skills }),
      ...(workspace.length > 0 && { workspace }),
    },
    revision: cacheBust === undefined ? "code:sandbox" : `code:sandbox:${cacheBust}`,
    sandboxRoot: join(rootManifest.agentRoot, "sandbox"),
    selector,
    workspaceEntries,
  });
}

async function collectDirectoryFiles(
  rootDir: string,
  prefix = "",
): Promise<readonly { readonly relativePath: string; readonly content: Buffer }[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: { readonly relativePath: string; readonly content: Buffer }[] = [];
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await collectDirectoryFiles(full, rel)));
    } else if (entry.isFile()) {
      files.push({ content: await readFile(full), relativePath: rel });
    }
  }
  return files;
}

async function collectManifestSkillFiles(
  manifest: AgentSourceManifest,
): Promise<readonly { readonly relativePath: string; readonly content: Buffer }[]> {
  const files: { readonly relativePath: string; readonly content: Buffer }[] = [];
  for (const source of sourcesOf(manifest, "skill")) {
    if (source.sourceKind !== "markdown") continue;
    const fullPath = join(manifest.agentRoot, source.logicalPath);
    const skillName = slugOf(source);
    if (source.logicalPath.endsWith("/SKILL.md")) {
      for (const file of await collectDirectoryFiles(dirname(fullPath))) {
        files.push({ content: file.content, relativePath: `${skillName}/${file.relativePath}` });
      }
    } else {
      files.push({ content: await readFile(fullPath), relativePath: `${skillName}/SKILL.md` });
    }
  }
  return files;
}

async function loadSubagent(
  manifest: AgentSourceManifest,
  name: string,
  options: LoadAgentOptions & { readonly appRoot: string },
): Promise<
  | {
      readonly kind: "remote";
      readonly remote: import("#public/definitions/remote-agent.js").RemoteAgentDefinition;
      readonly toolMode: "default" | "deferred" | "hidden";
    }
  | {
      readonly kind: "static";
      readonly agent: SessionAgent;
      readonly toolMode: "default" | "deferred" | "hidden";
    }
  | {
      readonly kind: "dynamic";
      readonly agent: SessionAgent;
      readonly evaluate: (ctx: DynamicContext) => Promise<AgentDefinition | null>;
    }
> {
  const loadedConfig = await configOf(manifest, options.appRoot, options.cacheBust);
  if (loadedConfig.kind === "remote") {
    const toolMode =
      loadedConfig.remote.tool === false
        ? "hidden"
        : loadedConfig.remote.tool === "deferred"
          ? "deferred"
          : "default";
    return { kind: "remote", remote: loadedConfig.remote, toolMode };
  }
  const agent = await agentOf(
    manifest,
    { isRoot: false, name, nodeId: subagentNodeId(name) },
    options,
  );
  if (loadedConfig.kind === "dynamic") {
    return { agent, evaluate: loadedConfig.evaluate, kind: "dynamic" };
  }
  const toolMode =
    loadedConfig.config.tool === false
      ? "hidden"
      : loadedConfig.config.tool === "deferred"
        ? "deferred"
        : "default";
  return { agent, kind: "static", toolMode };
}

type LoadedConfig =
  | { readonly kind: "static"; readonly config: AgentDefinition }
  | {
      readonly kind: "remote";
      readonly remote: import("#public/definitions/remote-agent.js").RemoteAgentDefinition;
    }
  | {
      readonly kind: "dynamic";
      readonly evaluate: (ctx: DynamicContext) => Promise<AgentDefinition | null>;
    };

async function configOf(
  manifest: AgentSourceManifest,
  appRoot: string,
  cacheBust: string | undefined,
): Promise<LoadedConfig> {
  if (manifest.configModule === undefined) {
    throw new Error(`${where(manifest)}: an agent loaded from a directory needs its agent.ts.`);
  }
  const value = await importExport(manifest, manifest.configModule, appRoot, cacheBust);
  if (isDynamicSentinel(value)) {
    const evalFn = dynamicEvaluate(value);
    return {
      evaluate: async (ctx) => (await evalFn(ctx)) as AgentDefinition | null,
      kind: "dynamic",
    };
  }
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === "remote"
  ) {
    return {
      kind: "remote",
      remote: value as import("#public/definitions/remote-agent.js").RemoteAgentDefinition,
    };
  }
  if (!isDefinedAgent(value)) {
    throw new Error(
      `${where(manifest)}: ${manifest.configModule.logicalPath} must export defineAgent({ ... }).`,
    );
  }
  return { config: value, kind: "static" };
}

function lazy<T>(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
  bundledLoader?: BundledModuleLoader,
) {
  let loaded: Promise<unknown> | undefined;
  return async (ctx: DynamicContext): Promise<T> => {
    const value = await (loaded ??= importExport(
      manifest,
      source,
      appRoot,
      cacheBust,
      bundledLoader,
    ));
    return (isDynamicSentinel(value) ? await dynamicEvaluate(value)(ctx) : value) as T;
  };
}

async function loadAllInstructions(
  manifests: readonly AgentSourceManifest[],
  appRoot: string,
  cacheBust: string | undefined,
): Promise<{
  readonly dynamicDefinitions: readonly Definition[];
  readonly staticInstructions: readonly StaticInstruction[];
}> {
  const staticInstructions: StaticInstruction[] = [];
  const dynamicDefinitions: Definition[] = [];
  for (const manifest of manifests) {
    for (const source of sourcesOf(manifest, "instructions")) {
      const value =
        source.sourceKind === "markdown"
          ? source.definition
          : await importExport(manifest, source, appRoot, cacheBust);
      if (isDynamicSentinel(value)) {
        dynamicDefinitions.push(
          instructionsDefinition({
            evaluate: dynamicEvaluate(value),
            kind: "instructions",
            logicalPath: source.logicalPath,
            slug: slugOf(source),
            sourceId: source.sourceId,
            sourceKind: "module",
          }),
        );
        continue;
      }
      if (value === null || value === undefined) continue;
      if (typeof value === "string") {
        staticInstructions.push({
          content: value,
          name: slugOf(source),
          owner: { kind: "application" },
          role: "system",
        });
        continue;
      }
      const { content, role } = value as {
        readonly content: string;
        readonly role?: "system" | "user";
      };
      staticInstructions.push({
        content,
        name: slugOf(source),
        owner: { kind: "application" },
        role: role ?? "system",
      });
    }
  }
  return { dynamicDefinitions, staticInstructions };
}

function lazyTool(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
  bundledLoader?: BundledModuleLoader,
) {
  const load = lazy<AnyTool | null>(manifest, source, appRoot, cacheBust, bundledLoader);
  return async (ctx: DynamicContext) => {
    const tool = await load(ctx);
    if (tool !== null && isWorkflowToolDefinition(tool)) {
      const [entryPoint] = readWorkflowToolEntryPoints(tool);
      const fn = entryPoint === undefined ? undefined : Reflect.get(tool, entryPoint);
      if (typeof fn === "function") {
        const entryPath = join(manifest.agentRoot, source.logicalPath);
        const workflowId =
          readWorkflowFunctionId(fn) ??
          `code-workflow:${entryPath}:${cacheBust ?? "0"}:${entryPoint}`;
        if (readWorkflowFunctionId(fn) === undefined) {
          Object.defineProperty(fn, "workflowId", { configurable: true, value: workflowId });
        }
        registerCodeWorkflow(workflowId, fn as WorkflowFunction);
      }
    }
    return tool;
  };
}

async function importExport(
  manifest: AgentSourceManifest,
  source: ModuleSourceRef,
  appRoot: string,
  cacheBust: string | undefined,
  bundledLoader?: BundledModuleLoader,
) {
  const entryPath = join(manifest.agentRoot, source.logicalPath);
  const bundled = await bundledLoader?.load(entryPath);
  if (bundled !== undefined) return bundled[source.exportName ?? "default"];
  let namespace: Record<string, unknown>;
  if (cacheBust !== undefined) {
    namespace = await importReloadableModule({ appRoot, cacheBust, entryPath });
  } else {
    try {
      namespace = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
      namespace = await importReloadableModule({ appRoot, cacheBust: "init", entryPath });
    }
  }
  return namespace[source.exportName ?? "default"];
}

function staticModelResultOf(
  model: AgentDefinition["model"] | undefined,
  config: AgentDefinition | undefined,
): PublicAgentDynamicModelResult {
  if (
    config !== undefined &&
    (config.modelContextWindowTokens !== undefined || config.modelOptions !== undefined)
  ) {
    const selection: PublicAgentModelSelectionDefinition = {
      model: model as PublicAgentModelSelectionDefinition["model"],
      modelContextWindowTokens: config.modelContextWindowTokens,
      modelOptions: config.modelOptions,
    };
    return selection;
  }
  return model as PublicAgentDynamicModelResult;
}

function namespaced(namespace: string | undefined, name: string): string {
  return namespace === undefined ? name : `${namespace}__${name}`;
}

function toolSlugOf(source: { readonly logicalPath: string }): string {
  const stripped = source.logicalPath.startsWith("tools/")
    ? source.logicalPath.slice("tools/".length)
    : source.logicalPath;
  const withoutExt = stripped.includes(".")
    ? stripped.slice(0, stripped.lastIndexOf("."))
    : stripped;
  return withoutExt.replaceAll("/", "-");
}

function slugOf(source: { readonly logicalPath: string }): string {
  const base = source.logicalPath.split("/").at(-1)!;
  return base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
}

const where = (manifest: AgentSourceManifest) => `The agent at ${manifest.agentRoot}`;
