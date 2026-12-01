# effect-operator-kit

Shared Effect plumbing for the lidless operator CLIs (adguardctrl, immichctrl, jellyctrl, librenmsctrl, n8nctrl): config primitives, an HTTP request kernel, a typed error algebra, opt-in retry, redaction hooks, and MCP result helpers.

Design and API contract: [docs/design.md](docs/design.md). Service behavior stays in each ctrl repo. This package owns only the duplicated skeleton.

## Tool annotations

`annotate`, the tier presets (`READ_ONLY`, `ADDITIVE`, `UPDATE`, `DESTRUCTIVE`), `assertNoDrift` and `assertToolAnnotations` give every MCP tool explicit hints. Anything not declared read-only is `destructiveHint: true` unless the app opts out per tool, because Executor v2 prompts only on `destructiveHint === true`.

```ts
import { annotate, READ_ONLY } from "@lidless-labs/effect-operator-kit";

server.tool("items_list", "List items", schema, READ_ONLY, handler);
server.tool("items_create", "Create an item", schema, annotate({ destructive: false }), handler);
server.tool("items_delete", "Delete an item", schema, annotate(), handler);
```

## Bounded, structured results

`ok()` and `fail()` emit compact JSON text plus `structuredContent` (for object payloads) and cap the result at 90,000 UTF-8 bytes by default, under Executor v2's 100,000 byte limit. The cap is measured on the serialized result, so the text block (escaped again as JSON), `structuredContent` and any legacy `details` all count, and an object payload that appears in both text and `structuredContent` counts twice. An oversize result is cut with a `[truncated: ...]` marker and `structuredContent` becomes `{ truncated: true, originalBytes, returnedBytes, maxBytes }`. `toMcpResult`, `runAsMcpTool` and `toToolHandler` apply the same cap to results an app built by hand.

```ts
import { configureResults } from "@lidless-labs/effect-operator-kit";

// Once at startup. Both fields are optional.
configureResults({ maxBytes: 60_000, legacyDetails: true });
```

The non-standard `details` field is no longer emitted. Set `legacyDetails: true` (process-wide or per call) while consumers still read it.

## HTTP response limits

`sendRequest` keeps `timeoutMs` active until the entire response body has been
consumed. A stalled body fails with `TimeoutError`. Interrupting the Effect
aborts the fetch and cancels its body reader.

Responses default to a 10 MiB limit on bytes delivered by the response stream,
including decompressed bytes when fetch decodes content encoding. Set
`HttpContext.maxResponseBytes` for a client default or
`HttpRequest.maxResponseBytes` for a request override. The cap must be a positive
safe integer. Success and error bodies share the cap, including
`responseType: "none"`, which still returns bounded `bodyText`. Oversized bodies
fail with `ResponseTooLargeError`, which the default retry predicate does not
retry. Consumers with exhaustive `OperatorError` switches must handle this tag.

Retries remain disabled unless the caller opts in through `withRetry`. The
built-in predicate retries only read methods (GET, HEAD and OPTIONS), because a
failed response cannot prove that a mutation was not applied. Redirect-policy
rejections are non-retryable configuration errors. A custom `shouldRetry`
predicate may permit writes only when the caller establishes replay safety,
such as a server-enforced idempotency key.

Redirects are rejected by default, including requests that use a custom
`AuthStrategy` or authentication headers. Set `redirect: "same-origin"` on the
context or request to allow up to 10 redirects on the original origin. Each hop
rejects URL userinfo and origin changes before another request is sent.
Same-origin redirects keep header precedence and fetch method/body semantics:
301/302 change POST to GET, 303 changes methods other than GET/HEAD to GET, and
307/308 preserve the method and body. One deadline covers the entire chain and
final body. Injected fetch implementations must honor `redirect: "manual"` and
the supplied abort signal.

## Streamable HTTP server

`@lidless-labs/effect-operator-kit/streamable-http` replaces the per-repo copies of the HTTP transport. It needs `@modelcontextprotocol/sdk` (an optional peer dependency, so the main entry point does not load it).

```ts
import { runStreamableHttpServer } from "@lidless-labs/effect-operator-kit/streamable-http";

await runStreamableHttpServer({
  name: "example-mcp",
  envPrefix: "EXAMPLE_MCP_HTTP", // EXAMPLE_MCP_HTTP_TOKEN, _HOST, _PORT, _ALLOWED_HOSTS, _ALLOWED_ORIGINS
  defaultPort: 3120,
  createServer: () => createExampleMcpServer(config),
  distinctFrom: [config.apiKey],
});
```

It binds loopback by default and refuses a wildcard bind. A bearer token (32 characters or more, constant-time compare) is required on any non-loopback bind and enforced whenever one is set. Host and Origin are checked against loopback, the bound address and the explicit `allowedHosts` / `allowedOrigins` lists (a guard against cross-site requests. The server sends no CORS headers and does not answer preflight, so it is for non-browser MCP clients), bodies are capped at 1 MiB, and sessions are capped (128) and reaped when idle (30 minutes). Pass `stateless: true` for one server per request with no sessions.

Set `requestMatching: "exact"` to match the raw HTTP request target against `path` and `healthPath`. A query string or a different spelling of the path yields a 404 unless it is part of the configured target. This mode accepts Host authorities whose parsed hostname matches the configured bind host or one of `localhost`, `127.0.0.1`, and `[::1]`. The configured hostname is lowercased for comparison, and the returned URL uses it. Origin headers must equal their canonical HTTP(S) origin and use one of those three loopback names. Explicit `allowedHosts` and `allowedOrigins` still extend these rules, including entries read through `envPrefix`.

Set `requestProfile: "strict"` for exact matching and a required bearer token on every bind, including loopback. The bearer scheme is case-insensitive and the token is compared as received after the scheme's single space. Kit HTTP errors use `text/plain` and close the connection. The SDK continues to format MCP responses.

By default, an open SSE stream keeps its session alive, and disconnecting restarts the idle clock. Set `expireIdleSessionsWithOpenStreams: true` to allow expiry while a stream is open. In this mode, starting and completing the SSE request both count as activity. Active POST calls keep their sessions alive in both modes.

Set `postTimeoutMs` to a positive integer up to `2_147_483_647` to limit each MCP POST. The timer starts after routing and access checks, before body reading, and includes asynchronous server setup and handler work. A timeout before dispatch returns HTTP 408 for an incomplete upload or 504 for a complete upload. After dispatch, outstanding calls receive JSON-RPC errors with their original IDs through the SDK's JSON response. Each POST has its own deadline, including concurrent calls in the same session. If the session has already closed and the SDK cannot deliver a reply, the POST returns HTTP 504 by its deadline.

Import `getStreamableHttpPostSignal` from the same entry point. Inside an SDK request handler, combine the POST signal with the SDK's cancellation signal before passing it downstream.

```ts
const postSignal = getStreamableHttpPostSignal();
const signal = postSignal ? AbortSignal.any([extra.signal, postSignal]) : extra.signal;
signal.throwIfAborted();
```

With `postTimeoutMs` configured, the POST signal aborts with a `TimeoutError` on expiry or an `AbortError` on disconnect. Use `getStreamableHttpPostBudget()` in an SDK request handler to get the remaining time and a signal that also aborts on explicit cancellation of that call. Pass the same signal to consecutive operations and result processing, and combine it with `extra.signal` to include SDK lifecycle signals. `remainingMs()` reads the original deadline and returns zero after expiry or cancellation. Explicit cancellation settles the original call and allows its batch siblings to finish independently.

Handler cleanup depends on downstream code honoring the signal. The kit disposes a pending factory's resources once the factory finishes. Keep payload sizes and synchronous processing bounded. The kit checks elapsed time before handing replies to the SDK, and timers run when Node.js regains control.
