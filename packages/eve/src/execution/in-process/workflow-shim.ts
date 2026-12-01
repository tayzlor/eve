import { ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import {
  AuthKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import { ownerFieldsOf, ownerReference } from "#execution/agent-sessions/owner.js";
import type { RunHost } from "#execution/run-host.js";
import { ensureSandboxAccess, type EnsuredSandboxAccess } from "#execution/sandbox/ensure.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import type { WorkflowToolRunContext } from "#execution/tools/workflow/ask.js";
import { workflowToolStep } from "#execution/tools/workflow/step.js";
import { withWorkflowStepAuthorization } from "#execution/tools/workflow/step-execution.js";
import { resolveSessionAgent } from "#runtime/sessions/runtime-context-keys.js";
import { runtimeNodeId } from "#runtime/sessions/session-agent.js";
import { eveGlobal } from "#shared/eve-global.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { SandboxEnvironmentIdentity } from "#shared/sandbox-environment.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolContext } from "#tools/definition.js";

const InProcessWorkflowHostKey = new ContextKey<RunHost>("eve.in-process-workflow-host");

interface WebhookEntry {
  readonly respondWith?: Response | "manual";
  readonly resume: (request: RequestWithResponse) => void;
}

interface RequestWithResponse extends Request {
  respondWith(response: Response): Promise<void>;
}

function webhookRegistry(): Map<string, WebhookEntry> {
  return eveGlobal("eve.in-process-webhooks", () => new Map<string, WebhookEntry>());
}

function activeRunHost(): RunHost | undefined {
  return contextStorage.getStore()?.get(InProcessWorkflowHostKey);
}

function requireHost(api: string): RunHost {
  const host = activeRunHost();
  if (host === undefined) {
    throw new Error(`\`${api}()\` can only be called inside a workflow function`);
  }
  return host;
}

function parseDurationMs(input: number | string | Date): number {
  if (input instanceof Date) return Math.max(0, input.getTime() - Date.now());
  if (typeof input === "number") return Math.max(0, input);
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(input);
  if (match === null) throw new Error(`Invalid sleep duration: "${input}"`);
  const amount = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const scale =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  return Math.max(0, Math.round(amount * scale));
}

export class InProcessFatalError extends NonRetryableError {
  constructor(message: string) {
    super(message);
  }
}

export class InProcessRetryableError extends Error {
  readonly retryAfter?: number | string | Date;

  constructor(message: string, options?: { readonly retryAfter?: number | string | Date }) {
    super(message);
    this.name = "RetryableError";
    this.retryAfter = options?.retryAfter;
  }
}

function sleep(duration: number | string | Date): Promise<void> {
  const host = requireHost("sleep");
  return host.sleep(parseDurationMs(duration));
}

function createHook<T = unknown>(options?: { readonly token?: string }) {
  const host = requireHost("createHook");
  const hook = host.createHook<T>(options?.token);
  const iterator = hook[Symbol.asyncIterator]();
  const nextValue = async (): Promise<T> => {
    const result = await iterator.next();
    return result.value;
  };
  return {
    dispose: () => hook.dispose(),
    token: hook.token,
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return nextValue().then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return iterator;
    },
  };
}

function createWebhook(options?: {
  readonly respondWith?: Response | "manual";
  readonly token?: string;
}) {
  const host = requireHost("createWebhook");
  const hook = host.createHook<RequestWithResponse>(options?.token);
  const baseUrl = (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  );
  const url = `${baseUrl}/.well-known/workflow/v1/webhook/${encodeURIComponent(hook.token)}`;
  const queue: RequestWithResponse[] = [];
  let waiting: ((request: RequestWithResponse) => void) | undefined;
  const entry: WebhookEntry = {
    respondWith: options?.respondWith,
    resume(request) {
      if (waiting !== undefined) {
        const resolve = waiting;
        waiting = undefined;
        resolve(request);
      } else {
        queue.push(request);
      }
    },
  };
  webhookRegistry().set(hook.token, entry);

  const nextRequest = (): Promise<RequestWithResponse> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<RequestWithResponse>((resolve) => {
      waiting = resolve;
    });
  };
  const dispose = (): void => {
    if (webhookRegistry().get(hook.token) === entry) {
      webhookRegistry().delete(hook.token);
    }
    hook.dispose();
  };

  return {
    dispose,
    token: hook.token,
    url,
    then<TResult1 = RequestWithResponse, TResult2 = never>(
      onfulfilled?: ((value: RequestWithResponse) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return nextRequest().then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator](): AsyncIterator<RequestWithResponse, void> {
      return {
        async next(): Promise<IteratorResult<RequestWithResponse, void>> {
          return { done: false, value: await nextRequest() };
        },
        async return(): Promise<IteratorResult<RequestWithResponse, void>> {
          dispose();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

export function hasInProcessWorkflowHost(): boolean {
  return activeRunHost() !== undefined;
}

export function inProcessSleep(duration: number | string | Date): Promise<void> {
  return sleep(duration);
}

export function inProcessCreateHook<T = unknown>(options?: { readonly token?: string }) {
  const hook = createHook<T>(options);
  return {
    ...hook,
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    [Symbol.dispose](): void {
      void hook.dispose();
    },
  };
}

export function inProcessCreateWebhook(options?: {
  readonly respondWith?: Response | "manual";
  readonly token?: string;
}) {
  const hook = createWebhook(options);
  return {
    ...hook,
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    [Symbol.dispose](): void {
      hook.dispose();
    },
  };
}

export function inProcessWorkflowMetadata() {
  const host = requireHost("getWorkflowMetadata");
  return {
    url: process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000",
    workflowName: "in-process",
    workflowRunId: host.runId(),
    workflowStartedAt: new Date(),
  };
}

const WORKFLOW_SHIM_SYMBOL = Symbol.for("eve.in-process-workflow-shim");

export interface InProcessWorkflowShim {
  readonly attachStepMethods: (
    ctx: ToolContext,
    run: WorkflowToolRunContext,
  ) => () => Promise<void>;
  readonly hasHost: () => boolean;
  readonly createHook: typeof inProcessCreateHook;
  readonly createWebhook: typeof inProcessCreateWebhook;
  readonly sleep: typeof inProcessSleep;
  readonly getWorkflowMetadata: typeof inProcessWorkflowMetadata;
  readonly resumeHook: (token: string, payload: unknown) => Promise<void>;
  readonly start: <TArgs extends unknown[], TResult>(
    workflow: (...args: TArgs) => Promise<TResult>,
    args?: TArgs,
  ) => Promise<{
    readonly runId: string;
    readonly status: Promise<"pending" | "running" | "completed" | "failed" | "cancelled">;
    readonly returnValue: Promise<TResult>;
    cancel(): Promise<void>;
  }>;
}

function attachInProcessStepMethods(
  ctx: ToolContext,
  run: WorkflowToolRunContext,
): () => Promise<void> {
  const getTokenStep = workflowToolStep(
    async () => undefined,
    withWorkflowStepAuthorization(
      async (
        stepCtx: ToolContext,
        provider: Parameters<ToolContext["getToken"]>[0],
        options: Parameters<ToolContext["getToken"]>[1],
      ) => await stepCtx.getToken(provider, options),
    ),
  );
  const requireAuthStep = workflowToolStep(
    async () => undefined,
    withWorkflowStepAuthorization(
      async (
        stepCtx: ToolContext,
        provider: Parameters<ToolContext["requireAuth"]>[0],
        options: Parameters<ToolContext["requireAuth"]>[1],
      ) => await stepCtx.requireAuth(provider, options),
    ),
  );

  const loadAgent = async () =>
    await resolveSessionAgent(ownerReference(ownerFieldsOf(run.agentContext)));
  let sandboxOpening: Promise<EnsuredSandboxAccess> | undefined;
  const openSandbox = async (): Promise<EnsuredSandboxAccess> => {
    sandboxOpening ??= (async () => {
      const agent = await loadAgent();
      const sandbox = await agent.sandbox();
      if (sandbox === undefined) {
        throw new Error("This agent does not have a sandbox configured for ctx.getSandbox().");
      }
      const { sessionId, state } = run.agentContext.sandbox;
      const common = {
        nodeId: runtimeNodeId(agent),
        ownsSandbox: false,
        registry: sandbox.registry,
        sessionId,
        shutdownTracking: "none" as const,
        state: state ?? null,
      };
      return "preparedArtifact" in sandbox.template
        ? ensureSandboxAccess({
            ...common,
            appRoot: sandbox.template.appRoot,
            preparedArtifact: sandbox.template.preparedArtifact,
          })
        : ensureSandboxAccess({
            ...common,
            compiledArtifactsSource: sandbox.template.compiledArtifactsSource,
          });
    })();
    return await sandboxOpening;
  };

  const toFn = createToolChannelTo({
    createRuntime: () => {
      throw new Error("Cross-channel runtime is not configured for this in-process agent.");
    },
    delegated: run.agentContext.delegated === true,
    loadAgent,
  });

  const mutable = ctx as {
    getSandbox: ToolContext["getSandbox"];
    getToken: ToolContext["getToken"];
    requireAuth: ToolContext["requireAuth"];
    to: ToolContext["to"];
  };
  mutable.getToken = ((provider, options) =>
    getTokenStep(ctx, provider, options)) as ToolContext["getToken"];
  mutable.requireAuth = ((provider, options) =>
    requireAuthStep(ctx, provider, options)) as ToolContext["requireAuth"];
  mutable.getSandbox = (async (environment?: SandboxEnvironmentIdentity) => {
    const access = await openSandbox();
    if (environment !== undefined && access.environment?.provider !== environment.provider) {
      throw new InProcessFatalError(
        'ctx.getSandbox() in a "use step" function received a sandbox environment the session\'s sandbox does not use. ' +
          "Pass the environment the agent's sandbox definition opens, or call ctx.getSandbox() without one.",
      );
    }
    const opened = await access.open();
    if (opened === null) {
      throw new Error("The session's sandbox could not be opened.");
    }
    return opened;
  }) as ToolContext["getSandbox"];
  mutable.to = ((...toArgs: Parameters<ToolContext["to"]>) => {
    const target = toFn(...toArgs);
    const runWithStepContext = <T>(fn: () => Promise<T>): Promise<T> => {
      const container = new ContextContainer();
      container.set(AuthKey, ctx.session.auth.current);
      container.set(InitiatorAuthKey, ctx.session.auth.initiator);
      if (ctx.session.auth.steeredBy !== undefined && ctx.session.auth.steeredBy.length > 0) {
        container.set(SteeredByKey, ctx.session.auth.steeredBy);
      }
      container.set(SessionIdKey, ctx.session.id);
      container.setVirtualContext(SessionKey, { ...ctx.session, sessionId: ctx.session.id });
      return contextStorage.run(container, fn);
    };
    return {
      ...target,
      send: (message, options) => runWithStepContext(() => target.send(message, options)),
    };
  }) as ToolContext["to"];

  return async () => {
    if (sandboxOpening !== undefined) {
      const access = await sandboxOpening.catch(() => undefined);
      await access?.settle();
      await access?.release();
    }
  };
}

export function installInProcessWorkflowShim(
  resumeHook: (token: string, payload: unknown) => Promise<void>,
): void {
  const shim: InProcessWorkflowShim = {
    attachStepMethods: attachInProcessStepMethods,
    createHook: inProcessCreateHook,
    createWebhook: inProcessCreateWebhook,
    getWorkflowMetadata: inProcessWorkflowMetadata,
    hasHost: hasInProcessWorkflowHost,
    resumeHook,
    sleep: inProcessSleep,
    async start(workflow, args) {
      const runId = `wrun_in_process_${createUlid()}`;
      let status: "pending" | "running" | "completed" | "failed" | "cancelled" = "running";
      const returnValue = Promise.resolve()
        .then(() => workflow(...((args ?? []) as Parameters<typeof workflow>)))
        .then(
          (value) => {
            status = "completed";
            return value;
          },
          (error) => {
            status = "failed";
            throw error;
          },
        );
      void returnValue.catch(() => undefined);
      return {
        runId,
        get status() {
          return Promise.resolve(status);
        },
        returnValue,
        async cancel() {
          status = "cancelled";
        },
      };
    },
  };
  (globalThis as Record<PropertyKey, unknown>)[WORKFLOW_SHIM_SYMBOL] = shim;
}

export function runWithInProcessWorkflowHost<T>(host: RunHost, fn: () => Promise<T>): Promise<T> {
  installInProcessWorkflowShim((token, payload) => host.resumeHook(token, payload));
  const current = contextStorage.getStore();
  if (current !== undefined) {
    current.setVirtualContext(InProcessWorkflowHostKey, host);
    return fn();
  }
  const container = new ContextContainer();
  container.setVirtualContext(InProcessWorkflowHostKey, host);
  return contextStorage.run(container, fn);
}

export async function dispatchInProcessWebhook(
  token: string,
  request: Request,
): Promise<Response | undefined> {
  const entry = webhookRegistry().get(token);
  if (entry === undefined) return undefined;
  if (entry.respondWith === "manual") {
    let resolveResponse!: (response: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const req = Object.assign(request, {
      async respondWith(response: Response): Promise<void> {
        resolveResponse(response);
      },
    });
    entry.resume(req);
    return await responsePromise;
  }
  const req = Object.assign(request, {
    async respondWith(): Promise<void> {},
  });
  entry.resume(req);
  return entry.respondWith instanceof Response
    ? entry.respondWith.clone()
    : new Response(null, { status: 202 });
}
