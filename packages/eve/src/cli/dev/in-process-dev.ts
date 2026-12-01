import { pathToFileURL } from "node:url";
import { join } from "node:path";

import {
  defaultDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import {
  startInProcessHttpServer,
  type InProcessHttpServerHandle,
} from "#cli/dev/in-process-http.js";
import type { SessionAuthContext } from "#context/keys.js";
import { createSession, type EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import { installInProcessLocalDevCapability } from "#runtime/local-dev-capability.js";
import { codeSandbox } from "#runtime/sandbox/code-sandbox.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import type { SessionHandle } from "#shared/session.js";

const LOCAL_DEV_IDENTITY: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  readonly initialAgentInfo?: AgentInfoResult;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly interactiveClient?: boolean;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export async function startInProcessDev(
  options: StartInProcessDevOptions,
): Promise<InProcessDevHandle> {
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const sandbox = codeSandbox(HostSandbox.environment({ cwd: options.appRoot }), {
    appRoot: options.appRoot,
  });
  const previousEveDev = process.env.EVE_DEV;
  const restoreEveDev = () => {
    if (previousEveDev === undefined) {
      delete process.env.EVE_DEV;
    } else {
      process.env.EVE_DEV = previousEveDev;
    }
  };
  process.env.EVE_DEV = "1";
  let watched: WatchedAgent;
  try {
    watched = await watchAgent(agentRoot, {
      appRoot: options.appRoot,
      developmentExtensions: options.developmentExtensions ?? defaultDevelopmentExtensions(),
      onError: options.onError,
      onReload: options.onReload,
      sandbox,
    });
  } catch (error) {
    restoreEveDev();
    throw error;
  }
  const restoreCapability = installInProcessLocalDevCapability({
    appRoot: options.appRoot,
    interactiveClient: options.interactiveClient === true,
    withSuspendedSource: async (task) => {
      try {
        return await task();
      } finally {
        await watched.reload();
      }
    },
  });
  const initialAgentInfo = await readInitialAgentInfo(options.appRoot, agentRoot, watched.agent);
  const sessions = new Set<EmbeddedSession>();
  return {
    initialAgentInfo,
    watched,
    async createSession(): Promise<SessionHandle> {
      const session = await createSession(watched.agent, { identity: LOCAL_DEV_IDENTITY });
      sessions.add(session);
      return session;
    },
    async close(): Promise<void> {
      const open = [...sessions];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.close()));
      await watched.close();
      restoreCapability();
      restoreEveDev();
    },
  };
}

export function createInProcessDevelopmentServer(
  appRoot: string,
  options: DevelopmentServerOptions = {},
): DevelopmentServer {
  let devHandle: InProcessDevHandle | undefined;
  let httpServer: InProcessHttpServerHandle | undefined;

  return {
    async start(): Promise<DevelopmentServerHandle> {
      try {
        const dev = await startInProcessDev({
          appRoot,
          developmentExtensions: options.developmentExtensions,
          interactiveClient: false,
        });
        devHandle = dev;
        httpServer = await startInProcessHttpServer({
          agent: dev.watched.agent,
          getAgent: () => dev.watched.agent,
          host: options.host,
          port: options.port,
        });
        return {
          appRoot,
          kind: "started",
          url: httpServer.url,
        };
      } catch (error) {
        await httpServer?.close().catch(() => undefined);
        await devHandle?.close().catch(() => undefined);
        httpServer = undefined;
        devHandle = undefined;
        throw error;
      }
    },
    async close(): Promise<void> {
      await httpServer?.close();
      await devHandle?.close();
    },
  };
}

async function readInitialAgentInfo(
  appRoot: string,
  agentRoot: string,
  agent: WatchedAgent["agent"],
): Promise<AgentInfoResult | undefined> {
  try {
    const mod = (await import(pathToFileURL(join(agentRoot, "agent.ts")).href)) as {
      default?: {
        readonly description?: string;
        readonly model?: unknown;
        readonly name?: string;
        readonly reasoning?: AgentInfoResult["agent"]["model"]["reasoning"];
      };
    };
    const config = mod.default;
    const rawModel = config?.model;
    const modelId =
      typeof rawModel === "string"
        ? rawModel
        : typeof rawModel === "object" &&
            rawModel !== null &&
            "model" in rawModel &&
            typeof (rawModel as { model?: unknown }).model === "string"
          ? (rawModel as { model: string }).model
          : undefined;
    const model: AgentInfoResult["agent"]["model"] =
      modelId !== undefined
        ? {
            endpoint: { connected: false, kind: "gateway" },
            id: modelId,
            reasoning: config?.reasoning,
            routing: { kind: "gateway", target: modelId },
          }
        : {
            reasoning: config?.reasoning,
            routing: {
              kind: "dynamic",
              resolver: {
                logicalPath: "agent.ts",
                owner: { kind: "application" },
                slug: "model",
                sourceId: "agent.ts",
                sourceKind: "module",
              },
            },
          };
    return {
      agent: {
        agentRoot,
        appRoot,
        config: {
          binding: {
            backing: {
              externalDependencies: [],
              kind: "filesystem",
              sourcePath: join(agentRoot, "agent.ts"),
            },
            logicalPath: "agent.ts",
            owner: { kind: "application" },
          },
          logicalPath: "agent.ts",
          owner: { kind: "application" },
          sourceId: "agent.ts",
          sourceKind: "module",
        },
        description: config?.description ?? agent.description,
        model,
        name: config?.name ?? agent.name ?? "eve",
        nodeId: "root",
      },
      capabilities: { devRoutes: false },
      channels: { routes: [], shadowed: [] },
      composition: { disabled: [], shadowed: [] },
      connections: [],
      diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
      hooks: [],
      instructions: { dynamic: [], static: [] },
      kernelEffects: [],
      kind: "eve-agent-info",
      memories: [],
      mode: "development",
      remoteAgents: { entries: [], total: 0 },
      sandbox: {
        logicalPath: "sandbox.ts",
        owner: { feature: "host-sandbox", kind: "framework" },
        provider: "host",
        revisionHash: "host",
        sourceId: "sandbox.ts",
        sourceKind: "module",
      },
      schedules: [],
      skills: { dynamic: [], static: [] },
      subagents: { local: [], total: 0 },
      tools: { dynamic: [], static: [] },
      version: 5,
      workspace: { resourceRoot: null, rootEntries: [] },
    };
  } catch {
    return undefined;
  }
}
