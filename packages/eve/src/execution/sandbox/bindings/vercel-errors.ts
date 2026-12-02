import { isObject } from "#shared/guards.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function isVercelSandboxConnectionUnhealthyError(error: unknown): boolean {
  if (SandboxSessionGoneError.is(error)) return true;
  for (const candidate of walkErrorChain(error)) {
    if (candidate instanceof TypeError) return true;
    const status = readErrorStatus(candidate);
    if (
      status === 401 ||
      status === 403 ||
      status === 404 ||
      status === 408 ||
      status === 410 ||
      status === 429 ||
      (status !== undefined && status >= 500)
    ) {
      return true;
    }
    if (
      isObject(candidate) &&
      typeof candidate.code === "string" &&
      TRANSIENT_NETWORK_CODES.has(candidate.code)
    ) {
      return true;
    }
  }
  return false;
}

export function isVercelSnapshotUnavailableError(error: unknown): boolean {
  return errorChainContainsStatus(error, 410);
}

export function isVercelSnapshotNotFoundError(error: unknown): boolean {
  for (const candidate of walkErrorChain(error)) {
    if (readErrorStatus(candidate) !== 410 || !isObject(candidate)) continue;
    const body =
      isObject(candidate.json) && isObject(candidate.json.error) ? candidate.json.error : undefined;
    if (body?.code === "snapshot_not_found") return true;
  }
  return false;
}

export function isVercelSandboxNameConflictError(error: unknown): boolean {
  for (const candidate of walkErrorChain(error)) {
    const status = readErrorStatus(candidate);
    if (status === 409) return true;
    if (
      status === 400 &&
      /\bsandbox with the name\b.*\balready exists\b/is.test(readErrorText(candidate))
    ) {
      return true;
    }
  }
  return false;
}

function readErrorText(value: unknown): string {
  if (!isObject(value)) return "";
  const parts: string[] = [];
  if (typeof value.message === "string") parts.push(value.message);
  if (typeof value.text === "string") parts.push(value.text);
  const body = isObject(value.json) && isObject(value.json.error) ? value.json.error : undefined;
  if (body !== undefined && typeof body.message === "string") parts.push(body.message);
  return parts.join("\n");
}

export function isVercelSandboxMissingError(error: unknown): boolean {
  return errorChainContainsStatus(error, 404);
}

function errorChainContainsStatus(error: unknown, expectedStatus: number): boolean {
  for (const candidate of walkErrorChain(error)) {
    if (readErrorStatus(candidate) === expectedStatus) return true;
  }
  return false;
}

function readErrorStatus(value: unknown): number | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.status === "number") return value.status;
  if (typeof value.statusCode === "number") return value.statusCode;
  return isObject(value.response) && typeof value.response.status === "number"
    ? value.response.status
    : undefined;
}

function* walkErrorChain(error: unknown): Generator<unknown> {
  let current = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = isObject(current) ? current.cause : undefined;
  }
}
