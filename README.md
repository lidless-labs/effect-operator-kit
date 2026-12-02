# effect-operator-kit

`@lidless-labs/effect-operator-kit` is a TypeScript library for Effect-based operator CLIs and MCP servers. It reads environment settings, sends HTTP requests with typed errors, and turns handler output into bounded MCP results. The kit was built for adguardctrl, immichctrl, jellyctrl, librenmsctrl, and n8nctrl. Each operator defines its own service calls and tool policies.

## Install

Consumers pin this library as a Git dependency. For 0.3.1, use `github:lidless-labs/effect-operator-kit#v0.3.1` as the value of `@lidless-labs/effect-operator-kit` in your app's dependencies. The `prepare` script builds the ESM files and TypeScript declarations on Git install. See the [package manifest](package.json) and [0.3.0 migration guide](MIGRATION.md).

The package declares Effect `^3.21.4` as a peer dependency. The Streamable HTTP entry point requires `@modelcontextprotocol/sdk` `^1.32.1`. The package declares it as an optional peer dependency, so consumers using only the main entry point do not need it. The build targets Node.js 20 and CI uses Node.js 24. The manifest has no Node.js `engines` field. See the [build config](tsup.config.ts) and [CI workflow](.github/workflows/ci.yml).

## Public API

The [main entry point](src/index.ts) exports these helpers.

| API | Behavior |
| --- | --- |
| `fromProcessEnv`, `requiredString`, `parseTimeoutEnv`, `normalizeBaseUrl` | Read and validate config values. |
| `buildUrl`, `sendRequest`, `OperatorError` | Build URLs, send requests, and report failures as tagged Effect errors. |
| `withRetry`, `exponentialRetry` | Opt in to backoff. For HTTP requests, the built-in predicate retries transport failures, timeouts, and unexpected 5xx responses for read methods. |
| `redactString`, `runWithCliErrors` | Mask secrets in text and adapt typed failures for CLI stderr and exit status. |
| `annotate`, `READ_ONLY`, `ADDITIVE`, `UPDATE`, `DESTRUCTIVE` | Declare MCP tool hints. `assertNoDrift` checks a tier table against registered tools, and `assertToolAnnotations` audits recorded annotations. |
| `ok`, `fail`, `partialFailure`, `toMcpResult`, `runAsMcpTool`, `toToolHandler` | Build or adapt MCP results with a default limit of 90,000 UTF-8 bytes on the serialized result. Helpers include `structuredContent` for plain object payloads. |

See the [design notes](docs/design.md) for the API rationale.

## Outbound HTTP

`sendRequest` rejects redirects by default. Set `redirect: "same-origin"` to allow up to 10 hops on the original origin. One deadline covers the fetch, allowed redirects, and the final body read. The response stream defaults to a 10 MiB cap on success and error bodies, with a per-request override through `maxResponseBytes`. See the [HTTP implementation](src/http.ts).

```mermaid
flowchart TD
    A["Build request and start fetch deadline"] --> B["Fetch with manual redirect handling"]
    B -->|"Allowed same-origin redirect"| B
    B -->|"Rejected redirect"| C["ConfigError"]
    B -->|"Final response"| D["Read body within byte cap"]
    D -->|"Cap exceeded"| E["ResponseTooLargeError"]
    B -->|"Deadline expires"| F["TimeoutError"]
    D -->|"Deadline expires"| F
    D -->|"Body complete"| G["Check expected status"]
    G -->|"Unexpected status"| H["Map to OperatorError"]
    G -->|"Expected status"| I["Parse or return body"]
```

## Streamable HTTP

Import `createStreamableHttpServer` or `runStreamableHttpServer` from `@lidless-labs/effect-operator-kit/streamable-http` to serve an MCP server factory. The transport supports stateful sessions or a fresh server per request with `stateless: true`. It binds to loopback by default and checks Host and Origin. Set `requestProfile: "strict"` to match the raw request target exactly and require a bearer token on the MCP endpoint even on loopback. The default request body cap is 1 MiB. Stateful mode defaults to 128 sessions and a 30-minute idle timeout.

Set `postTimeoutMs` to bound each POST from body reading through handler dispatch and reply. A handler can read its remaining time and cancellation signal with `getStreamableHttpPostBudget()` and pass the signal to downstream work. Use `getStreamableHttpPostSignal()` when you only need the POST-wide signal. See the [transport implementation](src/streamable-http.ts).

## Develop

Run the same commands as CI with Node.js 24.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The [CI workflow](.github/workflows/ci.yml) runs these steps on Ubuntu for pull requests targeting `main`. The package is under the [MIT license](LICENSE).
