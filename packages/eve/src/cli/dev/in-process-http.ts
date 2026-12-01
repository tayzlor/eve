import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import type { ChannelAdapter } from "#channel/adapter.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { createCrossChannelToFn, type CrossChannelTarget } from "#channel/cross-channel-receive.js";
import type { HttpRouteDefinition, RouteHandlerArgs } from "#channel/routes.js";
import { createAttachSessionFn } from "#channel/session.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { eveChannel } from "#eve-channel/index.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import type { EveAuthResult } from "#eve-channel/types.js";
import { createInProcessRouteTools } from "#cli/dev/in-process-route-tools.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import { createInProcessRuntime } from "#execution/in-process/runtime.js";
import { passThroughBoundary } from "#execution/in-process/step-boundary.js";
import { dispatchInProcessWebhook } from "#execution/in-process/workflow-shim.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  attachAgentInfoRouteResponse,
  attachHomeRouteMetadata,
  attachRouteChannelName,
  attachRouteSessionCreator,
  attachSkillFileSource,
} from "#internal/nitro/routes/channel-route-context.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

const log = createLogger("cli.dev.in-process-http");

export interface InProcessHttpServerOptions {
  readonly agent: SessionAgent;
  readonly agentInfo?: AgentInfoResult;
  readonly agentRoot?: string;
  readonly channel?: ReturnType<typeof eveChannel>;
  readonly channels?: Readonly<Record<string, CompiledChannel>>;
  readonly getAgent?: () => SessionAgent;
  readonly caller?: SessionAuthContext;
  readonly host?: string;
  readonly port?: number;
  readonly serverId?: string;
}

export interface InProcessHttpServerHandle {
  readonly port: number;
  readonly runtime: Runtime;
  readonly url: string;
  close(): Promise<void>;
}

export async function startInProcessHttpServer(
  options: InProcessHttpServerOptions,
): Promise<InProcessHttpServerHandle> {
  const { agent } = options;
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const caller: SessionAuthContext = options.caller ?? {
    attributes: {},
    authenticator: "eve-dev",
    issuer: "eve-dev",
    principalId: "local-developer",
    principalType: "user",
    subject: "local-developer",
  };
  const defaultEveChannel =
    options.channel ??
    eveChannel({
      auth: async (): Promise<EveAuthResult> => ({ ...caller, allowAgentInfo: true }),
    });
  const allChannels: Record<string, CompiledChannel> = { ...(options.channels ?? {}) };
  if (allChannels.eve === undefined && isCompiledChannel(defaultEveChannel)) {
    allChannels.eve = defaultEveChannel;
  }
  const extraAdapters = new Map<string, ChannelAdapter>();
  const crossChannelTargets: CrossChannelTarget[] = [];
  for (const [name, ch] of Object.entries(allChannels)) {
    const chAdapter: ChannelAdapter = isCompiledChannel(ch) ? ch.adapter : { kind: "http" };
    extraAdapters.set(chAdapter.kind, chAdapter);
    crossChannelTargets.push({
      adapter: chAdapter,
      definition: ch,
      name,
      receive: ch.receive,
      turnPolicy: ch.turnPolicy,
    });
  }
  const getAgent = options.getAgent ?? (() => agent);
  let runtime!: ReturnType<typeof createInProcessRuntime>;
  const liveAgent: SessionAgent = new Proxy(agent, {
    get(_target, prop) {
      if (prop === "crossChannelTargets") return crossChannelTargets;
      if (prop === "crossChannelRuntime") return runtime;
      const current = getAgent();
      if (prop === "adapters") {
        const merged = new Map(current.adapters.adaptersByKind);
        for (const [kind, chAdapter] of extraAdapters) merged.set(kind, chAdapter);
        return { adaptersByKind: merged };
      }
      const value = Reflect.get(current, prop, current);
      return typeof value === "function" ? value.bind(current) : value;
    },
  });
  let handleRequest: (request: Request) => Promise<Response> = async () =>
    Response.json({ error: "Server starting.", ok: false }, { status: 503 });
  const server = createServer((req, res) => {
    void serveNodeRequest(req, res, handleRequest);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const boundHost =
    address.address === "0.0.0.0" || address.address === "::" ? "127.0.0.1" : address.address;
  const url = `http://${boundHost}:${address.port}`;

  const release = holdSessionAgent(agent);
  runtime = createInProcessRuntime(
    { agent: liveAgent },
    { callbackBaseUrl: url, stepBoundary: passThroughBoundary },
  );
  const to = createCrossChannelToFn(runtime, crossChannelTargets);
  interface MountedRoute {
    readonly adapter: ChannelAdapter;
    readonly attachSession: ReturnType<typeof createAttachSessionFn>;
    readonly channelName: string;
    readonly operations: ReturnType<typeof createChannelOperations>;
    readonly route: HttpRouteDefinition;
  }
  const mountedRoutes: MountedRoute[] = [];
  for (const [name, ch] of Object.entries(allChannels)) {
    const chAdapter: ChannelAdapter = isCompiledChannel(ch) ? ch.adapter : { kind: "http" };
    const operations = createChannelOperations({
      adapter: chAdapter,
      channelName: name,
      runtime,
      turnPolicy: ch.turnPolicy,
    });
    const attachSession = createAttachSessionFn(runtime, {
      channelName: name,
      turnPolicy: ch.turnPolicy,
    });
    for (const route of ch.routes) {
      if (route.transport === "websocket") continue;
      mountedRoutes.push({
        adapter: chAdapter,
        attachSession,
        channelName: name,
        operations,
        route,
      });
    }
  }
  const unsupported = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} isn't available on the in-process dev server.`);
  };
  const routeTools = createInProcessRouteTools({
    agentRoot: options.agentRoot,
    getAgent,
  });

  handleRequest = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    const webhookPrefix = "/.well-known/workflow/v1/webhook/";
    if (pathname.startsWith(webhookPrefix)) {
      const token = decodeURIComponent(pathname.slice(webhookPrefix.length));
      const webhookResponse = await dispatchInProcessWebhook(token, request);
      if (webhookResponse !== undefined) return webhookResponse;
    }
    if (
      request.method === "GET" &&
      pathname === EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH &&
      options.serverId !== undefined
    ) {
      return Response.json({ serverId: options.serverId });
    }
    for (const mounted of mountedRoutes) {
      const { adapter, attachSession, channelName, operations, route } = mounted;
      if (route.method !== request.method) continue;
      const params = matchRoute(route, pathname);
      if (params === undefined) continue;
      const args: RouteHandlerArgs = {
        attachSession,
        describe: routeTools.describe,
        experimental: {
          subscriptions: {
            emit: unsupported("Channel subscriptions"),
          },
        },
        from: operations.from,
        invokeTool: routeTools.invokeTool,
        listSkillFiles: routeTools.listSkillFiles,
        params,
        readSkill: routeTools.readSkill,
        requestIp: null,
        resolveSession: operations.resolveSession,
        to,
        waitUntil: (task) => {
          void Promise.resolve(task).catch((error: unknown) =>
            logError(log, "in-process dev background task failed", error, { channelName }),
          );
        },
      };
      attachRouteChannelName(args, channelName);
      attachHomeRouteMetadata(args, { agentName: agent.name ?? agent.id });
      if (routeTools.skillFiles !== undefined) {
        attachSkillFileSource(args, routeTools.skillFiles);
      }
      attachAgentInfoRouteResponse(args, async () =>
        options.agentInfo !== undefined
          ? Response.json(options.agentInfo)
          : Response.json({ error: "No inspection payload.", ok: false }, { status: 404 }),
      );
      attachRouteSessionCreator(args, async (input) => {
        const deliveryId = input.deliveryId ?? input.delivery?.deliveryId ?? randomUUID();
        const result = await runtime.createSession({
          ...input,
          adapter,
          channelName,
          delivery:
            input.delivery ??
            (input.input.message !== undefined
              ? {
                  channelKind: adapter.kind,
                  channelName,
                  deliveryId,
                  requestId: deliveryId,
                }
              : undefined),
          requestId: deliveryId,
        });
        return {
          ...result,
          deliveryId,
        };
      });
      try {
        return await route.handler(request, args);
      } catch (error) {
        const commandError = sessionCommandErrorResponse(error);
        if (commandError !== undefined) return commandError;
        const errorId = logError(log, "in-process dev route failed", error, { pathname });
        return Response.json(
          { error: "Channel handler failed.", errorId, ok: false },
          { status: 500 },
        );
      }
    }
    return Response.json({ error: "Not found.", ok: false }, { status: 404 });
  };

  return {
    port: address.port,
    runtime,
    url,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await runtime.dispose();
      release();
    },
  };
}

function matchRoute(
  route: HttpRouteDefinition,
  pathname: string,
): Readonly<Record<string, string>> | undefined {
  const patternParts = route.path.split("/").filter(Boolean);
  const pathParts = pathname.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i]!;
    if (expected.startsWith("*")) {
      const rest = pathParts.slice(i).map(decodeURIComponent).join("/");
      if (rest.length === 0) return undefined;
      params[expected.slice(1) || "*"] = rest;
      return params;
    }
    if (i >= pathParts.length) return undefined;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return patternParts.length === pathParts.length ? params : undefined;
}

async function serveNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (request: Request) => Promise<Response>,
): Promise<void> {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
    const url = new URL(req.url ?? "/", origin);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined;
    const init: RequestInit & { duplex?: "half" } = {
      headers,
      method,
      signal: controller.signal,
    };
    if (body !== undefined) {
      init.body = body;
      init.duplex = "half";
    }
    const response = await handle(new Request(url, init));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (response.body === null) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (controller.signal.aborted || res.destroyed) break;
        res.write(next.value);
      }
    } finally {
      reader.releaseLock();
      if (!res.writableEnded) res.end();
    }
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("Internal Server Error");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
