/**
 * Shared Streamable HTTP transport for the lidless MCP servers and ctrl apps.
 *
 * Import from `@lidless-labs/effect-operator-kit/streamable-http`. It is a
 * separate entry point because it needs `@modelcontextprotocol/sdk`, which the
 * rest of the kit does not.
 *
 * Defaults: bind to loopback, refuse a wildcard bind, require a bearer token
 * (at least 32 characters, compared in constant time) whenever the bind is not
 * loopback, check the Host and Origin headers against DNS rebinding and
 * cross-site requests, cap the request body at 1 MiB, answer with JSON, and
 * cap and reap idle sessions.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import {
  createServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CancelledNotificationSchema,
  isInitializeRequest,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";

export const DEFAULT_MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_MAX_SESSIONS = 128;
export const DEFAULT_SESSION_IDLE_MS = 30 * 60_000;
export const MIN_TOKEN_LENGTH = 32;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

/** The slice of `McpServer` or `Server` the factory needs. */
export interface ConnectableServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

/** A server plus extra cleanup, for apps that own a client or pool per server. */
export interface ServerResource {
  server: ConnectableServer;
  dispose(): Promise<void> | void;
}

export type ServerFactory = () =>
  | ConnectableServer
  | ServerResource
  | Promise<ConnectableServer | ServerResource>;

export interface StreamableHttpOptions {
  /** Called once per session, or once per request in stateless mode. */
  createServer: ServerFactory;
  /** Used in log lines and error messages. Defaults to `mcp`. */
  name?: string;
  /**
   * Prefix for the environment variables: `<PREFIX>_TOKEN`, `<PREFIX>_HOST`,
   * `<PREFIX>_PORT`, `<PREFIX>_ALLOWED_HOSTS` and `<PREFIX>_ALLOWED_ORIGINS`
   * (comma separated). Keeps each app's existing variable names, for example
   * `WAZUH_MCP_HTTP`. Explicit options below win over the environment.
   */
  envPrefix?: string;
  /** Environment to read. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  host?: string;
  port?: number;
  /** Used when neither `port` nor the environment sets one. Defaults to 3000. */
  defaultPort?: number;
  token?: string;
  /**
   * Upstream credentials the token must differ from, so a leaked MCP token is
   * never also the backend credential.
   */
  distinctFrom?: readonly string[];
  /**
   * Extra Host header values to accept, for a reverse proxy in front of the
   * server. A bare name (`mcp.example.com`) matches any port; `name:port`
   * matches that port only.
   */
  allowedHosts?: readonly string[];
  /**
   * Extra Origin values to accept, as exact origins like `https://host`. This is a request
   * guard: a browser request from any other origin is refused. The server sends no CORS
   * headers and does not answer preflight, so it serves non-browser MCP clients.
   */
  allowedOrigins?: readonly string[];
  /** Match raw request targets and use the literal loopback and configured Host policy. */
  requestMatching?: "exact";
  /** Use exact matching, require a bearer token, and return plain-text HTTP errors. */
  requestProfile?: "strict";
  /** One server and transport per POST, no sessions. GET and DELETE answer 405. */
  stateless?: boolean;
  path?: string;
  healthPath?: string;
  maxBodyBytes?: number;
  maxSessions?: number;
  sessionIdleMs?: number;
  /** Let idle sessions expire with standalone SSE streams open. Defaults to false. */
  expireIdleSessionsWithOpenStreams?: boolean;
  /** Deadline in milliseconds for an MCP POST after routing and access checks. Omit to disable. */
  postTimeoutMs?: number;
  /** How long close() lets running calls finish before dropping connections. Defaults to 5 seconds. */
  shutdownTimeoutMs?: number;
}

export interface StreamableHttpHandle {
  host: string;
  port: number;
  url: string;
  /**
   * Stop accepting requests and wait up to `shutdownTimeoutMs` for active work.
   * If a `createServer()` factory is still pending when that deadline expires,
   * `close()` can resolve first; the server and its resources are closed and
   * disposed asynchronously when the factory later settles.
   */
  close(): Promise<void>;
}

const LOOPBACK_AUTHORITIES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_NAMES = new Set([...LOOPBACK_AUTHORITIES, "::1"]);
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]"]);

const stripBrackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const toAuthority = (host: string): string => (host.includes(":") ? `[${host}]` : host);

/** True for localhost, 127.0.0.0/8, ::1 and ::ffff:127.0.0.0/8. */
export const isLoopbackHost = (host: string): boolean => {
  const bare = stripBrackets(host.trim().toLowerCase());
  if (isIP(bare) === 4) return bare.startsWith("127.");
  if (isIP(bare) === 6) {
    // Canonical form, so 0:0:0:0:0:0:0:1 and ::ffff:127.0.0.1 are recognized like ::1.
    const canonical = stripBrackets(new URL(`http://[${bare}]`).hostname);
    return canonical === "::1" || /^::ffff:7f[0-9a-f]{2}:/.test(canonical);
  }
  return LOOPBACK_NAMES.has(bare);
};

/** The unspecified address in any spelling, including the IPv4-mapped form that listens on IPv4. */
const isWildcardAddress = (address: string): boolean => {
  if (isIP(address) === 4) return address === "0.0.0.0";
  if (isIP(address) !== 6) return false;
  const canonical = stripBrackets(canonicalHostname(`[${address}]`));
  return canonical === "::" || canonical === "::ffff:0:0";
};

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/** Constant-time string equality: equal-length digests, so length is not leaked. */
export const secretsEqual = (a: string, b: string): boolean =>
  timingSafeEqual(digest(a), digest(b));

const bearerOf = (authorization: string | undefined, strict: boolean): string => {
  const supplied = authorization?.match(/^Bearer (.+)$/i)?.[1] ?? "";
  return strict ? supplied : supplied.trim();
};

const AUTHORITY = /^(\[[a-f\d:.]+\]|[a-z\d.-]+)(:\d+)?$/i;
const EXACT_AUTHORITY = /^(\[[a-f\d:]+\]|[a-z\d.-]+)(:\d+)?$/i;

interface HostRule {
  hostname: string;
  port: string | undefined;
}

// An IPv6 literal has several spellings (::ffff:127.0.0.1 and ::ffff:7f00:1). URL parsing
// picks one, so compare that form on both sides.
const canonicalHostname = (hostname: string): string => {
  if (!hostname.startsWith("[")) return hostname;
  try {
    return new URL(`http://${hostname}`).hostname;
  } catch {
    return hostname;
  }
};

const parseHostRule = (value: string): HostRule | undefined => {
  const trimmed = value.trim().toLowerCase();
  const match = AUTHORITY.exec(trimmed);
  if (!match) return undefined;
  const hostname = canonicalHostname(match[1]!);
  return { hostname, port: match[2]?.slice(1) };
};

const matchesHost = (headerValue: string | undefined, rules: readonly HostRule[]): boolean => {
  if (!headerValue) return false;
  // An authority only: no userinfo, path, whitespace or URL normalization tricks.
  const supplied = parseHostRule(headerValue);
  if (!supplied) return false;
  try {
    if (new URL(`http://${headerValue}`).hostname !== supplied.hostname) return false;
  } catch {
    return false;
  }
  return rules.some(
    (rule) =>
      rule.hostname === supplied.hostname &&
      (rule.port === undefined || rule.port === supplied.port),
  );
};

const matchesExactHost = (host: string | undefined, configuredHost: string): boolean => {
  if (!host || !EXACT_AUTHORITY.test(host)) return false;
  try {
    // The legacy policy compares the parsed hostname to the configured spelling and aliases.
    const { hostname } = new URL(`http://${host}`);
    return hostname === configuredHost || LOOPBACK_AUTHORITIES.has(hostname);
  } catch {
    return false;
  }
};

const matchesOrigin = (
  origin: string | undefined,
  allowed: ReadonlySet<string>,
  exactMatching: boolean,
): boolean => {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.origin !== origin) return false;
    const loopback = exactMatching ? LOOPBACK_AUTHORITIES.has(url.hostname) : isLoopbackHost(url.hostname);
    return loopback || allowed.has(origin);
  } catch {
    return false;
  }
};

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(body));
};

const sendRpcError = (response: ServerResponse, status: number, message: string): void =>
  sendJson(response, status, { jsonrpc: "2.0", error: { code: -32603, message }, id: null });

type SendHttpError = (response: ServerResponse, status: number, message: string, headers?: Record<string, string>) => void;

/** The time and cancellation shared by an opt-in HTTP POST and its current SDK call. */
export interface StreamableHttpPostBudget {
  readonly signal: AbortSignal;
  /** Milliseconds left on the POST's monotonic deadline. Returns 0 after interruption. */
  remainingMs(): number;
}

interface PostContext extends StreamableHttpPostBudget {
  transport: BoundedPostTransport;
  pending: Map<RequestId, PostCall>;
}

interface PostCall {
  post: PostContext;
  id: RequestId;
  initialize: boolean;
  controller: AbortController;
  budget: StreamableHttpPostBudget;
}

const postContext = new AsyncLocalStorage<{ post: PostContext; call?: PostCall }>();

/** POST-wide signal for the current opt-in HTTP handler. */
export const getStreamableHttpPostSignal = (): AbortSignal | undefined => postContext.getStore()?.post.signal;

/** Includes explicit cancellation of the current call, when called from an SDK request handler. */
export const getStreamableHttpPostBudget = (): StreamableHttpPostBudget | undefined => {
  return postContext.getStore()?.call?.budget;
};

class BoundedPostTransport extends StreamableHTTPServerTransport {
  closed = false;
  private readonly calls = new Map<RequestId, PostCall>();

  trackPosts(): void {
    const onmessage = this.onmessage;
    this.onmessage = (message, extra) => {
      const post = postContext.getStore()?.post;
      if (post?.transport !== this) return onmessage?.(message, extra);
      if (isJSONRPCRequest(message)) {
        const controller = new AbortController();
        const signal = AbortSignal.any([post.signal, controller.signal]);
        const call: PostCall = {
          post, id: message.id, initialize: isInitializeRequest(message), controller,
          budget: { signal, remainingMs: () => signal.aborted ? 0 : post.remainingMs() },
        };
        post.pending.set(call.id, call);
        this.calls.set(call.id, call);
        // A deadline can pass during the SDK's own request setup, before it calls onmessage.
        if (post.signal.aborted) {
          void this.settle(call, post.signal.reason.message).catch(() => {});
        } else if (post.remainingMs() > 0) {
          postContext.run({ post, call }, () => onmessage?.(message, extra));
        }
        return;
      }
      if ("method" in message && message.method === "notifications/cancelled") {
        const notice = CancelledNotificationSchema.safeParse(message);
        if (notice.success && notice.data.params.requestId !== undefined) {
          const call = this.calls.get(notice.data.params.requestId);
          // The protocol prohibits cancelling initialization.
          if (call?.initialize) return;
          if (call && call.post.remainingMs() > 0) {
            // The SDK handles its own signal. The kit signal covers all request IDs and
            // settling via send() lets the SDK retain completed siblings in the batch.
            call.controller.abort(new DOMException("Request cancelled", "AbortError"));
            void this.settle(call, "Request cancelled").catch(() => {});
          }
        }
      }
      onmessage?.(message, extra);
    };
  }

  private forget(call: PostCall): void {
    call.post.pending.delete(call.id);
    if (this.calls.get(call.id) === call) this.calls.delete(call.id);
  }

  async settle(call: PostCall, message: string): Promise<void> {
    this.forget(call);
    await super.send({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message } });
  }

  override async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const context = postContext.getStore();
    if (context?.post.transport !== this) return super.send(message, options);
    const { post, call: currentCall } = context;
    if (currentCall?.budget.signal.aborted || post.remainingMs() === 0) return;
    if (!(isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) || message.id == null) {
      return super.send(message, options);
    }

    const call = post.pending.get(message.id);
    if (!call || (currentCall && currentCall !== call)) return;
    let prepared: JSONRPCMessage;
    try {
      // Take a JSON snapshot so getters, toJSON and result processing run before the
      // deadline check. The SDK still owns correlation and the final wire format.
      const snapshot: unknown = JSON.parse(JSON.stringify(message));
      if (!(isJSONRPCResultResponse(snapshot) || isJSONRPCErrorResponse(snapshot)) || snapshot.id !== call.id) {
        throw new TypeError("Invalid JSON-RPC reply");
      }
      prepared = snapshot;
    } catch {
      if (post.remainingMs() > 0) await this.settle(call, "Response could not be serialized");
      return;
    }
    if (post.remainingMs() === 0 || call.budget.signal.aborted) return;
    await super.send(prepared, options);
    this.forget(call);
  }
}

const watchPost = (
  request: IncomingMessage,
  response: ServerResponse,
  timeoutMs: number,
  sendHttpError: SendHttpError,
) => {
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  let context: PostContext | undefined;
  let markInterrupted!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    markInterrupted = resolve;
  });
  const abort = async (reason: DOMException): Promise<void> => {
    if (controller.signal.aborted) return;
    stop();
    controller.abort(reason);
    const post = context;
    try {
      // The SDK owns JSON response and batch correlation. Settle each outstanding request
      // through its public send() API, even if the client socket has already gone away.
      if (post && post.pending.size > 0 && !post.transport.closed) {
        const results = await Promise.allSettled(
          [...post.pending.values()].map((call) => post.transport.settle(call, reason.message)),
        );
        if (!post.transport.closed && results.every((result) => result.status === "fulfilled")) return;
      }
      if (reason.name === "TimeoutError" && !response.destroyed && !response.writableEnded) {
        if (response.headersSent) response.destroy();
        else sendHttpError(response, request.complete ? 504 : 408, reason.message, { connection: "close" });
      }
    } finally {
      markInterrupted();
    }
  };

  const expire = () => void abort(new DOMException("POST deadline exceeded", "TimeoutError"));
  const remainingMs = () => {
    if (controller.signal.aborted) return 0;
    const remaining = Math.max(0, deadline - performance.now());
    if (remaining === 0 && !response.writableFinished) expire();
    return remaining;
  };
  const stop = () => {
    clearTimeout(timer);
    response.off("finish", stop);
    response.off("close", onClose);
  };
  const onClose = () => {
    if (!response.writableFinished) void abort(new DOMException("POST client disconnected", "AbortError"));
  };
  const tick = () => {
    const remaining = remainingMs();
    if (remaining > 0) timer = setTimeout(tick, Math.ceil(remaining)).unref();
  };
  let timer = setTimeout(tick, timeoutMs).unref();
  response.once("finish", stop);
  response.once("close", onClose);

  return {
    signal: controller.signal,
    remainingMs,
    async serve(transport: BoundedPostTransport, body: unknown): Promise<void> {
      if (remainingMs() === 0) return;
      context = { signal: controller.signal, remainingMs, transport, pending: new Map() };
      const handled = postContext.run({ post: context }, () => transport.handleRequest(request, response, body));
      await Promise.race([handled, interrupted]);
    },
  };
};

const readJsonBody = async (request: IncomingMessage, maxBytes: number, strict: boolean): Promise<unknown> => {
  const length = request.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new RequestError(413, "Request body too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket alive long enough to answer 413 on an oversized chunked body.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new RequestError(413, "Request body too large");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, strict ? "Invalid JSON" : "Invalid JSON request body");
  }
};

const originFormPath = (target: string | undefined): string | undefined => {
  if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) {
    return undefined;
  }
  try {
    return new URL(target, "http://localhost").pathname;
  } catch {
    return undefined;
  }
};

const splitList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

interface ResolvedConfig {
  name: string;
  host: string;
  port: number;
  token: string;
  exactHost: string | undefined;
  allowedHosts: HostRule[];
  allowedOrigins: Set<string>;
}

const resolveConfig = (options: StreamableHttpOptions): ResolvedConfig => {
  const env = options.env ?? process.env;
  const prefix = options.envPrefix;
  const fromEnv = (suffix: string): string | undefined =>
    prefix === undefined ? undefined : env[`${prefix}_${suffix}`];
  const label = (suffix: string): string => (prefix ? `${prefix}_${suffix}` : suffix.toLowerCase());

  const host = (options.host ?? fromEnv("HOST") ?? "127.0.0.1").trim();
  if (WILDCARD_HOSTS.has(host.toLowerCase())) {
    throw new Error(
      `${label("HOST")} must be a specific address, not a wildcard; bind the interface clients will use`,
    );
  }
  if (host.includes("/") || host.includes("@") || /\s/.test(host)) {
    throw new Error(`${label("HOST")} must be a host name or address`);
  }

  let port = options.port;
  if (port === undefined) {
    const raw = (fromEnv("PORT") ?? String(options.defaultPort ?? 3000)).trim();
    if (!/^\d+$/.test(raw)) throw new Error(`${label("PORT")} must be an integer from 0 to 65535`);
    port = Number(raw);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label("PORT")} must be an integer from 0 to 65535`);
  }

  // Header values arrive trimmed, so compare against the trimmed secret.
  const token = (options.token ?? fromEnv("TOKEN") ?? "").trim();
  if (token === "" && options.requestProfile === "strict") {
    throw new Error(`${label("TOKEN")} is required and must not be blank`);
  }
  if (token === "" && !isLoopbackHost(host)) {
    throw new Error(
      `${label("TOKEN")} is required when binding ${host}; only a loopback bind may run without one`,
    );
  }
  if (token !== "") {
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `${label("TOKEN")} must be at least ${MIN_TOKEN_LENGTH} characters (for example openssl rand -hex 32)`,
      );
    }
    if (options.distinctFrom?.some((credential) => credential && secretsEqual(token, credential))) {
      throw new Error(`${label("TOKEN")} must differ from the upstream credentials`);
    }
  }

  const authority = toAuthority(stripBrackets(host).toLowerCase());
  const exactHost = options.requestMatching === "exact" || options.requestProfile === "strict" ? authority : undefined;
  const rules: HostRule[] = [];
  if (exactHost === undefined) {
    rules.push({ hostname: canonicalHostname(authority), port: undefined });
    for (const name of LOOPBACK_AUTHORITIES) rules.push({ hostname: name, port: undefined });
  }
  for (const entry of [...(options.allowedHosts ?? []), ...splitList(fromEnv("ALLOWED_HOSTS"))]) {
    const rule = parseHostRule(entry);
    if (!rule) throw new Error(`${label("ALLOWED_HOSTS")} has an invalid entry: ${entry}`);
    rules.push(rule);
  }

  const allowedOrigins = new Set<string>();
  for (const entry of [...(options.allowedOrigins ?? []), ...splitList(fromEnv("ALLOWED_ORIGINS"))]) {
    let origin: string;
    try {
      origin = new URL(entry).origin;
    } catch {
      throw new Error(`${label("ALLOWED_ORIGINS")} has an invalid entry: ${entry}`);
    }
    if (origin === "null" || origin !== entry.replace(/\/$/, "")) {
      throw new Error(`${label("ALLOWED_ORIGINS")} entries must be exact origins like https://host: ${entry}`);
    }
    allowedOrigins.add(origin);
  }

  return { name: options.name ?? "mcp", host, port, token, exactHost, allowedHosts: rules, allowedOrigins };
};

// These limits protect memory and sessions. NaN or Infinity (an unparsed config value)
// would silently disable them, so refuse anything that is not a positive integer.
const positiveInteger = (name: string, value: number): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
};

interface Session {
  server: ConnectableServer;
  dispose: (() => Promise<void> | void) | undefined;
  transport: StreamableHTTPServerTransport;
  lastUsed: number;
  active: number;
  /** Open standalone SSE responses (GET). They keep the session alive but do not delay shutdown. */
  streams: number;
  disposed?: Promise<void>;
}

const unwrap = (created: ConnectableServer | ServerResource): ServerResource =>
  "dispose" in created && "server" in created
    ? created
    : { server: created as ConnectableServer, dispose: () => undefined };

/**
 * Start the Streamable HTTP server. Rejects on bad configuration (wildcard
 * bind, missing or short token, bad port) before it listens.
 */
export const createStreamableHttpServer = async (
  options: StreamableHttpOptions,
): Promise<StreamableHttpHandle> => {
  const config = resolveConfig(options);
  const { exactHost } = config;
  const strict = options.requestProfile === "strict";
  const sendHttpError: SendHttpError = (response, status, message, headers = {}) => {
    if (!strict) return sendJson(response, status, { error: message }, headers);
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, { ...headers, "content-type": "text/plain; charset=utf-8", connection: "close" });
    response.end(message);
  };
  const exactMatching = exactHost !== undefined;
  const path = options.path ?? "/mcp";
  const healthPath = options.healthPath ?? "/healthz";
  const maxBody = positiveInteger("maxBodyBytes", options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const maxSessions = positiveInteger("maxSessions", options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const idleMs = positiveInteger("sessionIdleMs", options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS);
  const shutdownMs = positiveInteger("shutdownTimeoutMs", options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
  const stateless = options.stateless ?? false;
  const expireIdleSessionsWithOpenStreams = options.expireIdleSessionsWithOpenStreams ?? false;
  const postTimeoutMs = options.postTimeoutMs;
  if (postTimeoutMs !== undefined && positiveInteger("postTimeoutMs", postTimeoutMs) > 2_147_483_647) {
    throw new Error("postTimeoutMs must fit in a Node.js timer");
  }

  const sessions = new Map<string, Session>();
  // Includes initializations in flight, so both capacity and shutdown cover them.
  const resources = new Set<Session>();
  // Disposals in progress, which no longer appear in `resources`.
  const disposals = new Set<Promise<void>>();
  let closing = false;

  // Idempotent and re-entrant: the promise is stored before any teardown runs, because
  // server.close() closes the transport, which calls back into dispose().
  const dispose = (session: Session): Promise<void> => {
    if (session.disposed) return session.disposed;
    let release!: () => void;
    session.disposed = new Promise<void>((resolve) => {
      release = resolve;
    });
    resources.delete(session);
    if (session.transport.sessionId) sessions.delete(session.transport.sessionId);
    // Both run inside a promise callback, so a hook that throws before returning
    // is settled like one that rejects, and the stored promise is always released.
    void Promise.allSettled([
      Promise.resolve().then(() => session.server.close()),
      Promise.resolve().then(() => session.dispose?.()),
    ]).then(() => release());
    // Keep the promise until it settles, so close() can wait for disposals that a DELETE,
    // the reaper or a stateless response started before it.
    const settled = session.disposed;
    disposals.add(settled);
    void settled.then(() => disposals.delete(settled));
    return settled;
  };

  // A client DELETE can arrive while a call on the same session is still running. Free the
  // session id now so nothing new reaches it, but give the running call up to the shutdown
  // timeout to finish before its server and resources are disposed. The transport ends the
  // call's HTTP response when it closes, so the wait is bounded rather than open-ended.
  // During shutdown close() drains active calls itself and then disposes.
  const disposeWhenIdle = async (session: Session): Promise<void> => {
    const until = Date.now() + shutdownMs;
    while (session.active > 0 && !closing && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!closing) await dispose(session);
  };

  // Slots reserved by sessions still being created, so concurrent initializations
  // cannot overshoot the cap while createServer is awaited.
  let pending = 0;
  const openWithinCap = async (signal?: AbortSignal): Promise<Session | undefined> => {
    // A session whose dispose() is still running holds its pool or client, so it counts too.
    if (resources.size + disposals.size + pending >= maxSessions) return undefined;
    pending += 1;
    try {
      return await open(signal);
    } finally {
      pending -= 1;
    }
  };

  const open = async (signal?: AbortSignal): Promise<Session | undefined> => {
    const { server, dispose: extra } = unwrap(await options.createServer());
    // A factory may resolve after shutdown has taken its snapshot or after the POST has ended.
    if (closing || signal?.aborted) {
      await Promise.allSettled([
        Promise.resolve().then(() => server.close()),
        Promise.resolve().then(() => extra?.()),
      ]);
      return undefined;
    }
    const TransportClass = postTimeoutMs === undefined ? StreamableHTTPServerTransport : BoundedPostTransport;
    const transport = new TransportClass({
      sessionIdGenerator: stateless ? undefined : randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
    });
    const session: Session = { server, dispose: extra, transport, lastUsed: Date.now(), active: 0, streams: 0 };
    resources.add(session);
    // A session that is still connecting counts as active, so close() waits for connect
    // to settle and then disposes a server that is really connected.
    session.active += 1;
    try {
      await server.connect(transport);
    } catch (error) {
      session.active -= 1;
      await dispose(session);
      throw error;
    }
    session.active -= 1;
    // close() may have started while connect was pending and already disposed this session,
    // possibly at the shutdown deadline while connect was still running. Close again now
    // that the connection exists; closing twice is harmless.
    if (closing) {
      await dispose(session);
      await Promise.resolve()
        .then(() => server.close())
        .catch(() => undefined);
      return undefined;
    }
    // connect installs its own onclose. Keep the SDK cleanup as well as ours. A client
    // DELETE closes the transport without going through close() or the reaper, so the
    // custom dispose hook has to run from here too.
    const onclose = transport.onclose;
    if (transport instanceof BoundedPostTransport) transport.trackPosts();
    transport.onclose = () => {
      if (transport instanceof BoundedPostTransport) transport.closed = true;
      if (transport.sessionId) sessions.delete(transport.sessionId);
      void disposeWhenIdle(session);
      onclose?.();
    };
    return session;
  };

  // While shutting down, drop the connection after the answer so close() is not held
  // open by a keep-alive socket that went idle after its sweep.
  const unavailable = (response: ServerResponse): void =>
    sendHttpError(response, 503, "Service unavailable", closing ? { connection: "close" } : {});

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (closing) return unavailable(response);
    const host = request.headers.host;
    const hostAllowed = (exactMatching && matchesExactHost(host, exactHost)) || matchesHost(host, config.allowedHosts);
    if (!hostAllowed || !matchesOrigin(request.headers.origin, config.allowedOrigins, exactMatching)) {
      return sendHttpError(response, 403, "Forbidden");
    }
    const target = exactMatching ? request.url : originFormPath(request.url);
    if (!exactMatching && target === undefined) return sendHttpError(response, 400, "Bad request");
    if (request.method === "GET" && target === healthPath) {
      return sendJson(response, 200, { status: "ok" }, strict ? { "content-type": "application/json" } : {});
    }
    if (target !== path) return sendHttpError(response, 404, "Not found");

    if (config.token !== "" && !secretsEqual(bearerOf(request.headers.authorization, strict), config.token)) {
      return sendHttpError(response, 401, "Unauthorized", { "www-authenticate": "Bearer" });
    }
    const allowed = stateless ? ["POST"] : ["GET", "POST", "DELETE"];
    if (!allowed.includes(request.method ?? "")) {
      return sendHttpError(response, 405, "Method not allowed", { allow: allowed.join(", ") });
    }
    const activeCall = request.method === "POST";
    const post = activeCall && postTimeoutMs !== undefined ? watchPost(request, response, postTimeoutMs, sendHttpError) : undefined;
    const body = activeCall ? await readJsonBody(request, maxBody, strict) : undefined;
    if (post?.remainingMs() === 0) return;
    const serve = (transport: StreamableHTTPServerTransport) => post && transport instanceof BoundedPostTransport
      ? post.serve(transport, body)
      : transport.handleRequest(request, response, body);
    // close() snapshots the resources; one created after that would never be disposed.
    if (closing) return unavailable(response);

    if (stateless) {
      // Registered before the server starts, so a client that drops while createServer() or
      // connect() is pending is seen. A call already running is waited for, bounded, instead
      // of closing its server and resources underneath the handler.
      let responseClosed = false;
      let current: Session | undefined;
      response.once("close", () => {
        responseClosed = true;
        if (current) void disposeWhenIdle(current);
      });
      const session = await openWithinCap(post?.signal);
      if (!session) return post?.remainingMs() === 0 ? undefined : unavailable(response);
      current = session;
      if (responseClosed || post?.remainingMs() === 0) {
        await dispose(session);
        return;
      }
      session.active += 1;
      try {
        await serve(session.transport);
      } catch (error) {
        await dispose(session);
        throw error;
      } finally {
        session.active -= 1;
        if (responseClosed) void dispose(session);
      }
      return;
    }

    const id = request.headers["mcp-session-id"];
    let session = typeof id === "string" ? sessions.get(id) : undefined;
    if (id !== undefined && !session) return sendHttpError(response, 404, "Session not found");
    let created = false;
    // Set when the client drops before its initialize response is finished, including while
    // createServer() or connect() is still pending. Nobody holds the new session id then.
    let abandoned = false;
    if (!session) {
      if (request.method !== "POST" || !isInitializeRequest(body)) {
        return sendHttpError(response, 400, "Initialize a session first");
      }
      response.once("close", () => {
        if (!response.writableFinished) abandoned = true;
      });
      session = await openWithinCap(post?.signal);
      if (!session) return post?.remainingMs() === 0 ? undefined : unavailable(response);
      created = true;
      if (abandoned || post?.remainingMs() === 0) {
        await dispose(session);
        return;
      }
    }
    session.lastUsed = Date.now();
    if (activeCall) session.active += 1;
    if (request.method === "GET" && !expireIdleSessionsWithOpenStreams) {
      // A standalone SSE channel stays open with no POSTs. Count it until it closes so the
      // idle reaper does not dispose a session that is still in use.
      session.streams += 1;
      response.once("close", () => {
        session.streams -= 1;
        session.lastUsed = Date.now();
      });
    }
    try {
      await serve(session.transport);
    } finally {
      if (activeCall) session.active -= 1;
      session.lastUsed = Date.now();
      if (created && (abandoned || post?.signal.aborted || !session.transport.sessionId)) await dispose(session);
    }
  };

  const listener: NodeHttpServer = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof RequestError) {
        sendHttpError(response, error.status, error.message);
      } else if (strict) {
        sendHttpError(response, 500, "Internal server error");
      } else {
        sendRpcError(response, 500, "Internal server error");
      }
    });
  });
  listener.requestTimeout = 30_000;
  listener.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    // Node wants an IPv6 literal without brackets.
    listener.listen(config.port, stripBrackets(config.host), () => {
      listener.off("error", reject);
      resolve();
    });
  });
  const address = listener.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP listener did not bind a TCP port");
  }
  // Spellings such as "0", "0.0" or "0x0" pass the literal check but bind every interface.
  if (isWildcardAddress(address.address)) {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    throw new Error(
      `HOST "${config.host}" binds every interface; use the specific address clients will reach`,
    );
  }
  // The token rule was applied to the configured name. A name such as localhost can resolve
  // to a non-loopback address (a container hosts file), so check where it really bound.
  if (config.token === "" && !isLoopbackHost(address.address)) {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    throw new Error(
      `HOST "${config.host}" bound ${address.address}, which is not loopback; a token is required`,
    );
  }

  const reaper = setInterval(() => {
    for (const session of resources) {
      if (session.active === 0 && session.streams === 0 && Date.now() - session.lastUsed > idleMs) {
        void dispose(session).catch(() => undefined);
      }
    }
  }, Math.min(60_000, Math.max(10, idleMs)));
  reaper.unref();

  const boundHost = toAuthority(address.address);
  if (!exactMatching) {
    // A configured DNS name resolves to this address, and the URL handed back uses the address.
    config.allowedHosts.push({ hostname: canonicalHostname(boundHost.toLowerCase()), port: undefined });
  }
  let closePromise: Promise<void> | undefined;
  return {
    host: address.address,
    port: address.port,
    url: `http://${exactHost ?? boundHost}:${address.port}${path}`,
    close() {
      closePromise ??= (async () => {
        closing = true;
        clearInterval(reaper);
        const stopped = new Promise<void>((resolve, reject) => {
          listener.close((error) => (error ? reject(error) : resolve()));
        });
        let deadlineHit = false;
        const deadline = setTimeout(() => {
          deadlineHit = true;
          listener.closeAllConnections();
        }, shutdownMs);
        deadline.unref();
        try {
          // Let calls already running finish before their server and resources are torn down.
          while ([...resources].some((session) => session.active > 0) && !deadlineHit) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await Promise.allSettled([...[...resources].map(dispose), ...disposals]);
          listener.closeIdleConnections();
          await stopped;
        } finally {
          clearTimeout(deadline);
        }
      })();
      return closePromise;
    },
  };
};

/**
 * Start the server for a `*-http` bin: log the URL to stderr and close
 * gracefully on SIGINT and SIGTERM. Never logs the token.
 */
export const runStreamableHttpServer = async (
  options: StreamableHttpOptions,
): Promise<StreamableHttpHandle> => {
  const handle = await createStreamableHttpServer(options);
  console.error(`${options.name ?? "mcp"} HTTP listening on ${handle.url}`);
  const shutdown = (): void => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    void handle.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return handle;
};
