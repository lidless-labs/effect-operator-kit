// The tokens below are generated fixtures for this test file, not credentials.
// content-guard: allow secret/bearer-token file
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import dns from "node:dns";
import { hostname as osHostname, networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  DEFAULT_MAX_BODY_BYTES,
  createStreamableHttpServer,
  getStreamableHttpPostBudget,
  getStreamableHttpPostSignal,
  isLoopbackHost,
  secretsEqual,
  type StreamableHttpHandle,
  type StreamableHttpOptions,
} from "../src/streamable-http.js";

const TOKEN = "t".repeat(32);

const makeServer = (): McpServer => {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  server.tool("echo", "Echo text", { text: z.string() }, async ({ text }) => ({
    content: [{ type: "text", text }],
  }));
  return server;
};

const started: StreamableHttpHandle[] = [];

const start = async (
  overrides: Partial<StreamableHttpOptions> = {},
): Promise<StreamableHttpHandle> => {
  const handle = await createStreamableHttpServer({
    createServer: makeServer,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    ...overrides,
  });
  started.push(handle);
  return handle;
};

afterEach(async () => {
  await Promise.all(started.splice(0).map((handle) => handle.close()));
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const raw = (
  handle: StreamableHttpHandle,
  init: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    address?: string;
  } = {},
): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: init.address ?? "127.0.0.1",
        port: handle.port,
        method: init.method ?? "GET",
        path: init.path ?? "/mcp",
        headers: init.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });

const auth = { authorization: `Bearer ${TOKEN}` };
const jsonHeaders = {
  ...auth,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const initializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
});

describe("configuration", () => {
  it("binds loopback by default", async () => {
    const handle = await createStreamableHttpServer({ createServer: makeServer, port: 0 });
    started.push(handle);
    expect(handle.host).toBe("127.0.0.1");
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/mcp`);
  });

  it.each(["0.0.0.0", "::", "[::]", ""])("refuses the wildcard bind %j", async (host) => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, host, port: 0, token: TOKEN }),
    ).rejects.toThrow(/not a wildcard|specific address/);
  });

  it("requires a token on a non-loopback bind", async () => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, host: "192.0.2.10", port: 0 }),
    ).rejects.toThrow(/TOKEN|token/);
  });

  it("allows no token on loopback and then does not demand a bearer", async () => {
    const handle = await start({ token: undefined });
    const res = await raw(handle, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: initializeBody,
    });
    expect(res.status).toBe(200);
  });

  it("requires a token when a loopback name resolves to a non-loopback address", async () => {
    const external = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal);
    if (!external) return; // no external interface on this machine
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      options: unknown,
      callback?: (error: Error | null, address: unknown, family?: number) => void,
    ) => {
      const done = (typeof options === "function" ? options : callback)!;
      const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
      if (all) done(null, [{ address: external.address, family: 4 }]);
      else done(null, external.address, 4);
    }) as never);
    try {
      await expect(
        createStreamableHttpServer({ createServer: makeServer, host: "localhost", port: 0 }),
      ).rejects.toThrow(/not loopback; a token is required/);
    } finally {
      lookup.mockRestore();
    }
  });

  it("refuses alternate spellings of the wildcard address after resolution", async () => {
    for (const host of ["0", "0.0", "0x0", "::ffff:0.0.0.0", "0:0:0:0:0:ffff:0:0", "0:0:0:0:0:0:0:0"]) {
      await expect(
        createStreamableHttpServer({ createServer: makeServer, host, port: 0, token: TOKEN }),
        host,
      ).rejects.toThrow(/binds every interface/);
    }
  });

  it("accepts a bracketed IPv6 literal", async () => {
    let handle: StreamableHttpHandle;
    try {
      handle = await start({ host: "[::1]", token: undefined });
    } catch (error) {
      // No IPv6 loopback on this machine.
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    expect(handle.host).toBe("::1");
    expect(handle.url).toContain("[::1]");
  });

  it.each([
    ["maxBodyBytes", Number.NaN],
    ["maxBodyBytes", 0],
    ["maxSessions", Number.POSITIVE_INFINITY],
    ["maxSessions", -1],
    ["sessionIdleMs", Number.NaN],
    ["sessionIdleMs", 1.5],
  ])("rejects a %s of %s before listening", async (name, value) => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, port: 0, [name]: value }),
    ).rejects.toThrow(new RegExp(`${name} must be a positive integer`));
  });

  it("rejects a token shorter than 32 characters even on loopback", async () => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, port: 0, token: "short" }),
    ).rejects.toThrow(/at least 32 characters/);
  });

  it("rejects a token equal to an upstream credential", async () => {
    await expect(
      createStreamableHttpServer({
        createServer: makeServer,
        port: 0,
        token: TOKEN,
        distinctFrom: ["other", TOKEN],
      }),
    ).rejects.toThrow(/must differ from the upstream credentials/);
  });

  it("reads each app's existing environment variable names from a prefix", async () => {
    const handle = await createStreamableHttpServer({
      createServer: makeServer,
      envPrefix: "APP_MCP_HTTP",
      env: { APP_MCP_HTTP_TOKEN: TOKEN, APP_MCP_HTTP_PORT: "0", APP_MCP_HTTP_HOST: "127.0.0.1" },
    });
    started.push(handle);
    const res = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(res.status).toBe(200);
  });

  it("names the prefixed variable in errors", async () => {
    await expect(
      createStreamableHttpServer({
        createServer: makeServer,
        envPrefix: "APP_MCP_HTTP",
        env: { APP_MCP_HTTP_HOST: "0.0.0.0", APP_MCP_HTTP_TOKEN: TOKEN },
      }),
    ).rejects.toThrow(/APP_MCP_HTTP_HOST/);
    await expect(
      createStreamableHttpServer({
        createServer: makeServer,
        envPrefix: "APP_MCP_HTTP",
        env: { APP_MCP_HTTP_PORT: "70000" },
      }),
    ).rejects.toThrow(/APP_MCP_HTTP_PORT must be an integer/);
    await expect(
      createStreamableHttpServer({
        createServer: makeServer,
        envPrefix: "APP_MCP_HTTP",
        env: { APP_MCP_HTTP_TOKEN: "x" },
      }),
    ).rejects.toThrow(/APP_MCP_HTTP_TOKEN must be at least 32/);
  });

  it("uses the default port when none is set", async () => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, env: {}, defaultPort: 70000 }),
    ).rejects.toThrow(/integer from 0 to 65535/);
  });

  it("rejects malformed allowed hosts and origins", async () => {
    await expect(
      createStreamableHttpServer({ createServer: makeServer, port: 0, allowedHosts: ["a b"] }),
    ).rejects.toThrow(/invalid entry/);
    await expect(
      createStreamableHttpServer({
        createServer: makeServer,
        port: 0,
        allowedOrigins: ["https://host/path"],
      }),
    ).rejects.toThrow(/exact origins/);
  });

  it.each([0, 1.5, Number.POSITIVE_INFINITY, 2_147_483_648])("rejects postTimeoutMs %s", async (postTimeoutMs) => {
    await expect(createStreamableHttpServer({ createServer: makeServer, port: 0, postTimeoutMs }))
      .rejects.toThrow(/postTimeoutMs/);
  });
});

describe("helpers", () => {
  it.each([
    "localhost",
    "127.0.0.1",
    "127.9.9.9",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "[0000:0000:0000:0000:0000:0000:0000:0001]",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
  ])(
    "treats %s as loopback",
    (host) => expect(isLoopbackHost(host)).toBe(true),
  );

  it.each(["192.0.2.10", "example.com", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "10.0.0.1", "::2", "::ffff:10.0.0.1"])(
    "does not treat %s as loopback",
    (host) => expect(isLoopbackHost(host)).toBe(false),
  );

  it("compares secrets without leaking length", () => {
    expect(secretsEqual("a", "a")).toBe(true);
    expect(secretsEqual("a", "ab")).toBe(false);
    expect(secretsEqual("", "x")).toBe(false);
  });
});

describe("authentication", () => {
  it("answers 401 with a challenge for a missing, wrong or malformed bearer", async () => {
    const handle = await start();
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { authorization: TOKEN },
      { authorization: `Basic ${TOKEN}` },
    ]) {
      const res = await raw(handle, { method: "POST", headers, body: "{}" });
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
  });

  it("serves the health path without a token", async () => {
    const handle = await start();
    const res = await raw(handle, { path: "/healthz" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });

  it("answers 404 for other paths", async () => {
    const handle = await start();
    expect((await raw(handle, { path: "/other", headers: auth })).status).toBe(404);
  });

  it("answers 400 for a non origin-form request target", async () => {
    const handle = await start();
    expect((await raw(handle, { path: "//evil.example/mcp", headers: auth })).status).toBe(400);
  });

  it("answers 405 for an unsupported method", async () => {
    const handle = await start();
    const res = await raw(handle, { method: "PUT", headers: auth });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, POST, DELETE");
  });
});

describe("Host and Origin checks", () => {
  const post = (handle: StreamableHttpHandle, headers: Record<string, string>) =>
    raw(handle, { method: "POST", headers: { ...jsonHeaders, ...headers }, body: initializeBody });

  it("accepts loopback Host values and the bound address", async () => {
    const handle = await start();
    for (const host of [`127.0.0.1:${handle.port}`, `localhost:${handle.port}`, `[::1]:${handle.port}`]) {
      expect((await post(handle, { host })).status, host).toBe(200);
    }
  });

  it("accepts the address in the returned url when bound by a DNS name", async () => {
    const name = osHostname();
    let addresses: string[];
    try {
      addresses = (await lookup(name, { all: true })).map(({ address, family }) =>
        new URL(`http://${family === 6 ? `[${address}]` : address}`).hostname,
      );
    } catch {
      return; // the machine name does not resolve here, so there is nothing to bind by name
    }
    const handle = await start({ host: name });
    const url = new URL(handle.url);
    expect(addresses).toContain(url.hostname);
    const address = url.hostname.replace(/^\[|\]$/g, "");
    const res = await raw(handle, { path: "/healthz", address, headers: { host: url.host } });
    expect(res.status).toBe(200);
  });

  it("compares IPv6 authorities in canonical form", async () => {
    const handle = await start({ host: "::ffff:127.0.0.1", token: undefined, allowedHosts: ["[::FFFF:7F00:1]:9"] });
    const url = new URL(handle.url);
    for (const host of [url.host, "[::ffff:127.0.0.1]:1234", "[0:0:0:0:0:ffff:7f00:1]"]) {
      const res = await raw(handle, { path: "/healthz", headers: { host } });
      expect(res.status, host).toBe(200);
    }
    const other = await raw(handle, { path: "/healthz", headers: { host: "[::ffff:10.0.0.1]" } });
    expect(other.status).toBe(403);
  });

  it("rejects a Host that is not loopback, bound or allowed (DNS rebinding)", async () => {
    const handle = await start();
    for (const host of ["evil.example", "evil.example:80", "127.0.0.1@evil.example", "127.0.0.1/x", "127.1"]) {
      expect((await post(handle, { host })).status, host).toBe(403);
    }
  });

  it("accepts an explicitly allowed Host, by name or by name and port", async () => {
    const byName = await start({ allowedHosts: ["mcp.example.com"] });
    expect((await post(byName, { host: "mcp.example.com" })).status).toBe(200);
    expect((await post(byName, { host: "mcp.example.com:8443" })).status).toBe(200);
    const byPort = await start({ allowedHosts: ["mcp.example.com:8443"] });
    expect((await post(byPort, { host: "mcp.example.com:8443" })).status).toBe(200);
    expect((await post(byPort, { host: "mcp.example.com:9" })).status).toBe(403);
    expect((await post(byPort, { host: "mcp.example.com" })).status).toBe(403);
  });

  it("takes extra hosts and origins from the prefixed environment", async () => {
    const handle = await createStreamableHttpServer({
      createServer: makeServer,
      envPrefix: "APP_HTTP",
      env: {
        APP_HTTP_TOKEN: TOKEN,
        APP_HTTP_PORT: "0",
        APP_HTTP_ALLOWED_HOSTS: "a.example, b.example",
        APP_HTTP_ALLOWED_ORIGINS: "https://a.example",
      },
    });
    started.push(handle);
    expect((await post(handle, { host: "b.example", origin: "https://a.example" })).status).toBe(200);
  });

  it("allows a missing Origin and loopback origins, rejects the rest", async () => {
    const handle = await start();
    expect((await post(handle, {})).status).toBe(200);
    expect((await post(handle, { origin: "http://localhost:3000" })).status).toBe(200);
    for (const origin of ["https://evil.example", "null", "http://localhost:3000/", "file://x", "not a url"]) {
      expect((await post(handle, { origin })).status, origin).toBe(403);
    }
  });

  it("accepts an explicitly allowed Origin", async () => {
    const handle = await start({ allowedOrigins: ["https://app.example.com"] });
    expect((await post(handle, { origin: "https://app.example.com" })).status).toBe(200);
    expect((await post(handle, { origin: "https://other.example.com" })).status).toBe(403);
  });

  it("checks Host and Origin before the token", async () => {
    const handle = await start();
    const res = await raw(handle, { method: "POST", headers: { host: "evil.example" }, body: "{}" });
    expect(res.status).toBe(403);
  });
});

describe("exact request matching", () => {
  it.each([false, true])("checks the configured Host and resolved address (exact=%s)", async (exact) => {
    // Resolve a fixture name to a non-alias address on loopback without using DNS.
    const name = "operator.test";
    const address = "127.0.0.2";
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _options: dns.LookupAllOptions,
      callback: (error: null, addresses: dns.LookupAddress[]) => void,
    ) => {
      callback(null, [{ address, family: 4 }]);
    }) as typeof dns.lookup);
    let handle: StreamableHttpHandle;
    try {
      handle = await start({ host: name, requestMatching: exact ? "exact" : undefined });
    } finally {
      lookup.mockRestore();
    }
    const health = (host: string) => raw(handle, { path: "/healthz", address, headers: { host } });
    for (const host of ["OPERATOR.TEST:1234", "localhost", "[::1]", "127.0.0.1"]) {
      expect((await health(host)).status, host).toBe(200);
    }
    expect((await health("unrelated.test")).status).toBe(403);
    expect((await health(address)).status).toBe(exact ? 403 : 200);
    expect(new URL(handle.url).hostname).toBe(exact ? name : address);
  });

  it.each([false, true])("checks Origin and raw routes (exact=%s)", async (exact) => {
    const handle = await start({ requestMatching: exact ? "exact" : undefined });
    for (const origin of ["http://127.0.0.1", "http://localhost", "https://[::1]:8443"]) {
      expect((await raw(handle, { path: "/healthz", headers: { origin } })).status, origin).toBe(200);
    }
    for (const origin of ["https://operator.test", "http://localhost/"]) {
      expect((await raw(handle, { path: "/healthz", headers: { origin } })).status, origin).toBe(403);
    }
    const otherLoopback = await raw(handle, { path: "/healthz", headers: { origin: "http://127.0.0.2" } });
    expect(otherLoopback.status).toBe(exact ? 403 : 200);
    for (const path of ["/healthz?sample=1", "/sample/../healthz"]) {
      expect((await raw(handle, { path })).status, path).toBe(exact ? 404 : 200);
    }
    const post = (path: string) => raw(handle, { method: "POST", path, headers: jsonHeaders, body: initializeBody });
    expect((await post("/mcp?sample=1")).status).toBe(exact ? 404 : 200);
    expect((await post("/mcp")).status).toBe(200);
    const tokenless = await raw(handle);
    expect(tokenless.status).toBe(401);
    expect(tokenless.headers["www-authenticate"]).toBe("Bearer");
  });

  it("honors explicit Host and Origin allowlists in exact mode", async () => {
    const handle = await start({
      requestMatching: "exact",
      allowedHosts: ["operator.test:8443"],
      allowedOrigins: ["https://client.test"],
    });
    const health = (host: string, origin: string) =>
      raw(handle, { path: "/healthz", headers: { host, origin } });
    expect((await health("operator.test:8443", "https://client.test")).status).toBe(200);
    expect((await health("operator.test:9443", "https://client.test")).status).toBe(403);
    expect((await health("operator.test:8443", "https://client.test:8443")).status).toBe(403);
  });
});

describe("request body", () => {
  it("answers 413 for a Content-Length over the cap", async () => {
    const handle = await start({ maxBodyBytes: 1024 });
    const res = await raw(handle, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ pad: "x".repeat(2048) }),
    });
    expect(res.status).toBe(413);
  });

  it("answers 413 for an oversized body without trusting Content-Length", async () => {
    const handle = await start({ maxBodyBytes: 1024 });
    const res = await raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "transfer-encoding": "chunked" },
      body: JSON.stringify({ pad: "x".repeat(4096) }),
    });
    expect(res.status).toBe(413);
  });

  it("answers 400 for a malformed Content-Length and for invalid JSON", async () => {
    const handle = await start();
    expect(
      (await raw(handle, { method: "POST", headers: { ...jsonHeaders, "content-length": "1e9" }, body: "{}" }))
        .status,
    ).toBe(400);
    expect((await raw(handle, { method: "POST", headers: jsonHeaders, body: "{nope" })).status).toBe(400);
  });

  it("defaults the cap to 1 MiB", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(1_048_576);
  });
});

const sessionIdOf = (response: RawResponse): string => response.headers["mcp-session-id"] as string;

describe("sessions", () => {
  it("serves a full MCP exchange through the SDK client", async () => {
    const handle = await start();
    const client = new Client({ name: "c", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: auth },
      }),
    );
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["echo"]);
    const result = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    await client.close();
  });

  it("requires an initialize before any other request", async () => {
    const handle = await start();
    const res = await raw(handle, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
  });

  it("answers 404 for an unknown session id", async () => {
    const handle = await start();
    const res = await raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": "nope" },
      body: initializeBody,
    });
    expect(res.status).toBe(404);
  });

  it("caps concurrent sessions and frees a slot on DELETE", async () => {
    const handle = await start({ maxSessions: 1 });
    const first = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(first.status).toBe(200);
    const sessionId = first.headers["mcp-session-id"] as string;
    expect(sessionId).toBeTruthy();

    const second = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(second.status).toBe(503);

    const del = await raw(handle, { method: "DELETE", headers: { ...auth, "mcp-session-id": sessionId } });
    expect(del.status).toBe(200);
    // The slot is freed once the transport close callback runs.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(third.status).toBe(200);
  });

  it("does not exceed the cap under concurrent initializations", async () => {
    const handle = await start({
      maxSessions: 2,
      createServer: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return makeServer();
      },
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 503)).toHaveLength(4);
  });

  it("reaps idle sessions", async () => {
    let closed = 0;
    const handle = await start({
      sessionIdleMs: 30,
      createServer: () => {
        const server = makeServer();
        return { server, dispose: () => void (closed += 1) };
      },
    });
    const res = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const sessionId = res.headers["mcp-session-id"] as string;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(closed).toBe(1);
    const after = await raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(after.status).toBe(404);
  });

  it("does not reap a session that holds an open SSE stream", async () => {
    let closed = 0;
    const handle = await start({
      sessionIdleMs: 50,
      createServer: () => ({ server: makeServer(), dispose: () => void (closed += 1) }),
    });
    const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const sessionId = sessionIdOf(init);
    await raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const stream = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      method: "GET",
      path: "/mcp",
      headers: { ...auth, accept: "text/event-stream", "mcp-session-id": sessionId },
    });
    stream.on("error", () => undefined);
    stream.end();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closed).toBe(0);
    stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closed).toBe(1);
  });

  it("expires an open SSE stream after its active POST finishes when opted in", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const disposed = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const toolEntered = new Promise<void>((resolve) => { entered = resolve; });
    let handle: StreamableHttpHandle | undefined;
    try {
      handle = await start({
        sessionIdleMs: 100,
        expireIdleSessionsWithOpenStreams: true,
        createServer: () => {
          const server = makeServer();
          server.tool("slow", "Wait", {}, async () => {
            entered();
            await gate;
            return { content: [{ type: "text", text: "done" }] };
          });
          return { server, dispose: disposed };
        },
      });
      const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
      const sessionId = sessionIdOf(init);
      const headers = { ...jsonHeaders, "mcp-session-id": sessionId };
      const stream = httpRequest(handle.url, { headers: { ...headers, accept: "text/event-stream" } });
      const streamReady = once(stream, "response");
      stream.end();
      const [response] = await streamReady;
      response.resume();
      expect(response.statusCode).toBe(200);
      const onEnd = vi.fn();
      response.once("end", onEnd);

      const call = raw(handle, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } }),
      });
      await toolEntered;
      await vi.advanceTimersByTimeAsync(300);
      expect(disposed).not.toHaveBeenCalled();
      expect(onEnd).not.toHaveBeenCalled();
      release();
      expect((await call).body).toContain("done");

      const ended = once(response, "end");
      await vi.advanceTimersByTimeAsync(300);
      expect(disposed).toHaveBeenCalledTimes(1);
      await ended;
      expect((await raw(handle, { headers: { ...headers, accept: "text/event-stream" } })).status).toBe(404);
    } finally {
      release();
      await handle?.close();
      vi.useRealTimers();
    }
  });

  it("starts a fresh opted-in idle period when the SSE handler finishes on disconnect", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const handled = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");
    const disposed = vi.fn();
    let handle: StreamableHttpHandle | undefined;
    try {
      handle = await start({
        sessionIdleMs: 100,
        expireIdleSessionsWithOpenStreams: true,
        createServer: () => ({ server: makeServer(), dispose: disposed }),
      });
      const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
      const stream = httpRequest(handle.url, {
        headers: { ...auth, accept: "text/event-stream", "mcp-session-id": sessionIdOf(init) },
      });
      const streamReady = once(stream, "response");
      stream.end();
      const [response] = await streamReady;
      expect(response.statusCode).toBe(200);
      await vi.advanceTimersByTimeAsync(150);
      expect(disposed).not.toHaveBeenCalled();
      expect(handled).toHaveBeenCalledTimes(2);
      const streamHandled = handled.mock.results[1]!.value;
      stream.destroy();
      await streamHandled;
      await vi.advanceTimersByTimeAsync(50);
      expect(disposed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(disposed).toHaveBeenCalledTimes(1);
    } finally {
      await handle?.close();
      handled.mockRestore();
      vi.useRealTimers();
    }
  });

  it("disposes open sessions on close and then refuses requests", async () => {
    let disposed = 0;
    const handle = await createStreamableHttpServer({
      createServer: () => ({ server: makeServer(), dispose: () => void (disposed += 1) }),
      port: 0,
      token: TOKEN,
    });
    await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await handle.close();
    expect(disposed).toBe(1);
    await expect(raw(handle, { path: "/healthz" })).rejects.toThrow();
  });

  it("runs the custom dispose hook when a client ends its session with DELETE", async () => {
    let disposed = 0;
    const handle = await start({
      createServer: () => ({ server: makeServer(), dispose: () => void (disposed += 1) }),
    });
    const res = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const sessionId = res.headers["mcp-session-id"] as string;
    const del = await raw(handle, {
      method: "DELETE",
      headers: { ...auth, "mcp-session-id": sessionId },
    });
    expect(del.status).toBeLessThan(300);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(disposed).toBe(1);
    // The session is gone, and a later close() does not dispose it a second time.
    await handle.close();
    expect(disposed).toBe(1);
  });

  it("runs the custom dispose hook when the SDK client closes", async () => {
    let disposed = 0;
    const handle = await start({
      createServer: () => ({ server: makeServer(), dispose: () => void (disposed += 1) }),
    });
    const client = new Client({ name: "c", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      requestInit: { headers: auth },
    });
    await client.connect(transport);
    await transport.terminateSession();
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(disposed).toBe(1);
  });

  it("disposes a session whose factory finishes after close() began", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disposed = 0;
    const handle = await createStreamableHttpServer({
      createServer: async () => {
        entered();
        await gate;
        return { server: makeServer(), dispose: () => void (disposed += 1) };
      },
      port: 0,
      token: TOKEN,
    });
    const pendingInit = raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await factoryEntered;
    const closing = handle.close();
    release();
    const res = await pendingInit;
    await closing;
    expect(res.status).toBe(503);
    expect(disposed).toBe(1);
  });

  it("cleans up a factory that settles after close() reaches its deadline", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disposed = 0;
    let notifyDisposed!: () => void;
    const factoryDisposed = new Promise<void>((resolve) => {
      notifyDisposed = resolve;
    });
    const handle = await createStreamableHttpServer({
      createServer: async () => {
        entered();
        await gate;
        return {
          server: makeServer(),
          dispose: () => {
            disposed += 1;
            notifyDisposed();
          },
        };
      },
      port: 0,
      token: TOKEN,
      shutdownTimeoutMs: 20,
    });
    const pendingInit = raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody }).catch(
      () => undefined,
    );
    try {
      await factoryEntered;
      await handle.close();
      expect(disposed).toBe(0);
    } finally {
      release();
    }
    await Promise.all([pendingInit, factoryDisposed]);
    expect(disposed).toBe(1);
  });

  it("still disposes and closes when server.close() throws synchronously", async () => {
    let disposed = 0;
    const handle = await createStreamableHttpServer({
      createServer: () => {
        const server = makeServer();
        server.close = (() => {
          throw new Error("close failed");
        }) as never;
        return { server, dispose: () => void (disposed += 1) };
      },
      port: 0,
      token: TOKEN,
    });
    await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await expect(handle.close()).resolves.toBeUndefined();
    expect(disposed).toBe(1);
  });

  it("answers 503 for a session whose connect finishes after close() began", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const connectEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disposed = 0;
    const handle = await createStreamableHttpServer({
      createServer: () => {
        const server = makeServer();
        const connect = server.connect.bind(server);
        server.connect = (async (transport: never) => {
          entered();
          await gate;
          return connect(transport);
        }) as never;
        return { server, dispose: () => void (disposed += 1) };
      },
      port: 0,
      token: TOKEN,
    });
    const pendingInit = raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await connectEntered;
    const closing = handle.close();
    release();
    const res = await pendingInit;
    await closing;
    expect(res.status).toBe(503);
    expect(disposed).toBe(1);
  });

  it("disposes a connecting session only after connect settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const connectEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let connected = false;
    let connectedWhenClosed: boolean | undefined;
    const handle = await createStreamableHttpServer({
      createServer: () => {
        const server = makeServer();
        const connect = server.connect.bind(server);
        const close = server.close.bind(server);
        server.connect = (async (transport: never) => {
          entered();
          await gate;
          await connect(transport);
          connected = true;
        }) as never;
        server.close = (async () => {
          connectedWhenClosed ??= connected;
          await close();
        }) as never;
        return server;
      },
      port: 0,
      token: TOKEN,
    });
    const pendingInit = raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await connectEntered;
    const closing = handle.close();
    release();
    await pendingInit;
    await closing;
    expect(connectedWhenClosed).toBe(true);
  });

  it("closes a connection that finishes after the shutdown deadline", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const connectEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let connected = false;
    const closeStates: boolean[] = [];
    const handle = await createStreamableHttpServer({
      createServer: () => {
        const server = makeServer();
        const connect = server.connect.bind(server);
        const close = server.close.bind(server);
        server.connect = (async (transport: never) => {
          entered();
          await gate;
          await connect(transport);
          connected = true;
        }) as never;
        server.close = (async () => {
          closeStates.push(connected);
          await close();
        }) as never;
        return server;
      },
      port: 0,
      token: TOKEN,
      shutdownTimeoutMs: 100,
    });
    const pendingInit = raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody }).catch(
      () => undefined,
    );
    await connectEntered;
    await handle.close();
    release();
    await pendingInit;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first close ran at the deadline, before connect settled. A second one follows it.
    expect(closeStates[0]).toBe(false);
    expect(closeStates.at(-1)).toBe(true);
  });

  it("defers disposal after a DELETE until the running call finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const events: string[] = [];
    const handle = await start({
      createServer: () => {
        const server = new McpServer({ name: "test", version: "0.0.0" });
        server.tool("slow", "Wait", {}, async () => {
          started();
          await gate;
          events.push("tool-finished");
          return { content: [{ type: "text", text: "done" }] };
        });
        return { server, dispose: () => void events.push("disposed") };
      },
      shutdownTimeoutMs: 400,
    });
    const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const sessionId = sessionIdOf(init);
    const call = raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } }),
    }).catch(() => undefined);
    await toolStarted;
    const del = await raw(handle, { method: "DELETE", headers: { ...auth, "mcp-session-id": sessionId } });
    expect(del.status).toBeLessThan(300);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);
    release();
    // The transport ends the call's response on DELETE, so the reply itself is not awaited.
    void call;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(events).toEqual(["tool-finished", "disposed"]);
  });

  it("counts a session whose dispose() is still running against the cap", async () => {
    let finishDispose!: () => void;
    const disposerGate = new Promise<void>((resolve) => {
      finishDispose = resolve;
    });
    const handle = await start({
      maxSessions: 1,
      createServer: () => ({ server: makeServer(), dispose: () => disposerGate }),
    });
    const first = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await raw(handle, { method: "DELETE", headers: { ...auth, "mcp-session-id": sessionIdOf(first) } });
    const blocked = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(blocked.status).toBe(503);
    finishDispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const allowed = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(allowed.status).toBe(200);
  });

  it("disposes a stateful session when the client drops while it is starting", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disposed = 0;
    const handle = await start({
      maxSessions: 1,
      createServer: async () => {
        entered();
        await gate;
        return { server: makeServer(), dispose: () => void (disposed += 1) };
      },
    });
    const req = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      method: "POST",
      path: "/mcp",
      headers: jsonHeaders,
    });
    req.on("error", () => undefined);
    req.end(initializeBody);
    await factoryEntered;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(disposed).toBe(1);
    // The slot is free again.
    const next = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(next.status).toBe(200);
  });

  it("disposes a stateless server when the client drops while it is starting", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disposed = 0;
    const handle = await start({
      stateless: true,
      createServer: async () => {
        entered();
        await gate;
        return { server: makeServer(), dispose: () => void (disposed += 1) };
      },
    });
    const req = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      method: "POST",
      path: "/mcp",
      headers: jsonHeaders,
    });
    req.on("error", () => undefined);
    req.end(initializeBody);
    await factoryEntered;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(disposed).toBe(1);
  });

  it("close() waits for a disposal that a DELETE already started", async () => {
    let disposerDone = false;
    const handle = await start({
      createServer: () => ({
        server: makeServer(),
        dispose: async () => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          disposerDone = true;
        },
      }),
    });
    const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    await raw(handle, { method: "DELETE", headers: { ...auth, "mcp-session-id": sessionIdOf(init) } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(disposerDone).toBe(false);
    await handle.close();
    expect(disposerDone).toBe(true);
  });

  it("keeps a stateless call's resources until it finishes after the client drops", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const events: string[] = [];
    const handle = await start({
      stateless: true,
      shutdownTimeoutMs: 2000,
      createServer: () => {
        const server = new McpServer({ name: "test", version: "0.0.0" });
        server.tool("slow", "Wait", {}, async () => {
          started();
          await gate;
          events.push("tool-finished");
          return { content: [{ type: "text", text: "done" }] };
        });
        return { server, dispose: () => void events.push("disposed") };
      },
    });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } });
    const req = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      method: "POST",
      path: "/mcp",
      headers: jsonHeaders,
    });
    req.on("error", () => undefined);
    req.end(body);
    await toolStarted;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events).toEqual([]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events).toEqual(["tool-finished", "disposed"]);
  });

  it("lets a running call finish before disposing its session", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const events: string[] = [];
    const handle = await createStreamableHttpServer({
      createServer: () => {
        const server = new McpServer({ name: "test", version: "0.0.0" });
        server.tool("slow", "Wait", {}, async () => {
          started();
          await gate;
          events.push("tool-finished");
          return { content: [{ type: "text", text: "done" }] };
        });
        return { server, dispose: () => void events.push("disposed") };
      },
      port: 0,
      token: TOKEN,
    });
    const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const sessionId = sessionIdOf(init);
    const call = raw(handle, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } }),
    });
    await toolStarted;
    const closing = handle.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);
    release();
    const result = await call;
    await closing;
    expect(result.status).toBe(200);
    expect(result.body).toContain("done");
    expect(events).toEqual(["tool-finished", "disposed"]);
  });

  it("close is idempotent", async () => {
    const handle = await createStreamableHttpServer({ createServer: makeServer, port: 0 });
    await Promise.all([handle.close(), handle.close()]);
  });

  it("answers 500 without leaking the error when the factory throws", async () => {
    const handle = await start({
      createServer: () => {
        throw new Error("secret-detail");
      },
    });
    const res = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("secret-detail");
  });
});

it("settles an in-flight POST by its deadline when the client closes the session", async () => {
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const handle = await start({
    postTimeoutMs: 300,
    createServer: () => {
      const server = makeServer();
      server.tool("wait", "Wait", {}, async () => {
        entered.resolve();
        await complete.promise;
        return { content: [{ type: "text", text: "done" }] };
      });
      return server;
    },
  });

  const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
  const sessionHeaders = { ...jsonHeaders, "mcp-session-id": sessionIdOf(init) };
  const client = new AbortController();
  const pending = fetch(handle.url, {
    method: "POST",
    headers: sessionHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "wait" } }),
    signal: client.signal,
  });
  void pending.catch(() => undefined);
  try {
    await Promise.race([entered.promise, pending.then(() => Promise.reject(new Error("POST finished before entry")))]);
    const ended = await raw(handle, { method: "DELETE", headers: sessionHeaders });
    expect(ended.status).toBe(200);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "POST deadline exceeded" });
  } finally {
    complete.resolve();
    client.abort();
  }
});

describe.each([false, true])("POST lifetime (stateless: %s)", (stateless) => {
  it.each(["timeout", "disconnect"])("cancels only the interrupted POST on %s", async (outcome) => {
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<AbortSignal>();
    const complete = Promise.withResolvers<void>();
    const unrelatedEntered = Promise.withResolvers<void>();
    const finishUnrelated = Promise.withResolvers<void>();
    const completed = { content: [{ type: "text" as const, text: "done" }] };
    const handle = await start({
      stateless,
      postTimeoutMs: 500,
      createServer: () => {
        const server = makeServer();
        server.tool("wait", "Wait", {}, async () => {
          const signal = getStreamableHttpPostSignal()!;
          signal.addEventListener("abort", () => aborted.resolve(signal), { once: true });
          entered.resolve();
          await complete.promise;
          return completed;
        });
        server.tool("unrelated", "Wait for permission to finish", {}, async () => {
          const signal = getStreamableHttpPostSignal()!;
          unrelatedEntered.resolve();
          await finishUnrelated.promise;
          signal.throwIfAborted();
          return completed;
        });
        return server;
      },
    });
    const headers = { ...jsonHeaders } as Record<string, string>;
    if (!stateless) {
      const init = await raw(handle, { method: "POST", headers, body: initializeBody });
      expect(init.status).toBe(200);
      headers["mcp-session-id"] = sessionIdOf(init);
    }
    const call = (id: number, name: string) =>
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });
    const client = new AbortController();
    const interrupted = fetch(handle.url, { method: "POST", headers, body: call(0, "wait"), signal: client.signal });
    void interrupted.catch(() => undefined);
    try {
      await Promise.race([
        entered.promise,
        interrupted.then(() => {
          throw new Error("POST finished before the tool started");
        }),
      ]);
      // Give the second POST its own deadline with enough time to finish after the first.
      if (outcome === "timeout") await new Promise((resolve) => setTimeout(resolve, 150));
      const unrelated = raw(handle, { method: "POST", headers, body: call(2, "unrelated") });
      await unrelatedEntered.promise;
      if (outcome === "disconnect") client.abort();
      const signal = await aborted.promise;
      expect(signal.reason.name).toBe(outcome === "timeout" ? "TimeoutError" : "AbortError");
      if (outcome === "timeout") {
        const response = await interrupted;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ id: 0, error: { message: "POST deadline exceeded" } });
      } else {
        await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
      }
      complete.resolve();
      finishUnrelated.resolve();
      const response = await unrelated;
      expect(JSON.parse(response.body)).toMatchObject({ id: 2, result: completed });
      const followup = await raw(handle, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      expect(JSON.parse(followup.body)).toMatchObject({ id: 3, result: { tools: expect.any(Array) } });
    } finally {
      complete.resolve();
      finishUnrelated.resolve();
      client.abort();
    }
  });

  it("bounds the response while a server factory is pending and disposes the late resource", async () => {
    const release = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    let first = true;
    const handle = await start({
      stateless,
      postTimeoutMs: 100,
      maxSessions: 1,
      createServer: async () => {
        if (!first) return makeServer();
        first = false;
        await release.promise;
        return { server: makeServer(), dispose: () => disposed.resolve() };
      },
    });
    const initialize = () => raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    try {
      const response = await initialize();
      expect(response.status).toBe(504);
      expect(response.headers["mcp-session-id"]).toBeUndefined();
    } finally {
      release.resolve();
    }
    await disposed.promise;
    expect((await initialize()).status).toBe(200);
  });

  it("preserves completed responses in a batch when an unfinished handler times out", async () => {
    const handle = await start({
      stateless,
      postTimeoutMs: 150,
      createServer: () => {
        const server = makeServer();
        server.tool("wait", "Wait for cancellation", {}, async () => {
          const signal = getStreamableHttpPostSignal()!;
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          signal.throwIfAborted();
          return { content: [] };
        });
        return server;
      },
    });
    const headers = { ...jsonHeaders } as Record<string, string>;
    if (!stateless) {
      const init = await raw(handle, { method: "POST", headers, body: initializeBody });
      expect(init.status).toBe(200);
      headers["mcp-session-id"] = sessionIdOf(init);
    }
    const response = await raw(handle, {
      method: "POST",
      headers,
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "wait" } },
        { jsonrpc: "2.0", id: "done", method: "ping" },
      ]),
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject([
      { id: 0, error: { message: "POST deadline exceeded" } },
      { id: "done", result: {} },
    ]);
  });
});

describe("explicit POST cancellation", () => {
  it.each([0, 7])("settles request %s and preserves its batch and another POST", async (id) => {
    const entered = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const independentEntered = Promise.withResolvers<void>();
    const finishIndependent = Promise.withResolvers<void>();
    const completed = { content: [{ type: "text" as const, text: "done" }] };
    const handle = await start({
      postTimeoutMs: 1_000,
      createServer: () => {
        const server = makeServer();
        server.tool("wait", "Wait", {}, async (_args, extra) => {
          const signal = getStreamableHttpPostBudget()?.signal ?? extra.signal;
          signal.addEventListener("abort", () => cancelled.resolve(signal), { once: true });
          entered.resolve();
          await release.promise;
          return completed;
        });
        server.tool("independent", "Wait independently", {}, async (_args, extra) => {
          const signal = getStreamableHttpPostBudget()?.signal ?? extra.signal;
          independentEntered.resolve();
          await finishIndependent.promise;
          signal.throwIfAborted();
          return completed;
        });
        return server;
      },
    });
    const init = await raw(handle, { method: "POST", headers: jsonHeaders, body: initializeBody });
    const headers = { ...jsonHeaders, "mcp-session-id": sessionIdOf(init) };
    const post = (body: unknown) => raw(handle, { method: "POST", headers, body: JSON.stringify(body) });
    const call = (id: number, name: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });
    const original = post([call(id, "wait"), { jsonrpc: "2.0", id: "ping", method: "ping" }]);
    try {
      await entered.promise;
      const independent = post(call(2, "independent"));
      await independentEntered.promise;
      expect((await post({
        jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id },
      })).status).toBe(202);
      const response = await original;
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual([
        { jsonrpc: "2.0", id, error: { code: -32000, message: "Request cancelled" } },
        { jsonrpc: "2.0", id: "ping", result: {} },
      ]);
      expect((await cancelled.promise).reason.name).toBe("AbortError");
      release.resolve();
      finishIndependent.resolve();
      expect(JSON.parse((await independent).body)).toEqual({ jsonrpc: "2.0", id: 2, result: completed });
    } finally {
      release.resolve();
      finishIndependent.resolve();
    }
  });
});

describe("elapsed POST budget", () => {
  it("shares one budget across two individually short operations", async () => {
    const remaining: (number | undefined)[] = [];
    const handle = await start({
      stateless: true,
      postTimeoutMs: 300,
      createServer: () => {
        const server = makeServer();
        server.tool("sequence", "Two asynchronous operations", {}, async () => {
          const budget = getStreamableHttpPostBudget();
          const operation = async () => {
            remaining.push(budget?.remainingMs());
            await new Promise<void>((resolve) => setTimeout(resolve, 175));
            budget?.signal.throwIfAborted();
          };
          await operation();
          await operation();
          return { content: [] };
        });
        return server;
      },
    });
    const response = await raw(handle, {
      method: "POST", headers: jsonHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "sequence" } }),
    });
    expect(remaining).toEqual([expect.any(Number), expect.any(Number)]);
    expect(remaining[1]!).toBeLessThan(remaining[0]!);
    expect(remaining[1]!).toBeGreaterThan(0);
    expect(JSON.parse(response.body)).toMatchObject({ id: 0, error: { message: "POST deadline exceeded" } });
  });

  it.each([
    ["handler", 500],
    ["serialization", 501],
  ] as const)("rejects completion during %s when %d ms has elapsed", async (phase, elapsed) => {
    let now = 10_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const handle = await start({
        stateless: true,
        postTimeoutMs: 500,
        createServer: () => {
          const server = makeServer();
          server.tool("complete", "Complete around expiry", {}, async () => {
            if (phase === "handler") now += elapsed;
            return {
              content: [{ type: "text", text: "done" }],
              toJSON() {
                if (phase === "serialization") now += elapsed;
                return { content: this.content };
              },
            };
          });
          return server;
        },
      });
      const response = await raw(handle, {
        method: "POST", headers: jsonHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "complete" } }),
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ id: 1, error: { message: "POST deadline exceeded" } });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("strict HTTP request profile", () => {
  it("requires a token on loopback", async () => {
    await expect(start({ requestProfile: "strict", token: "" })).rejects.toThrow(/token.*required/i);
    expect((await start({ token: "" })).port).toBeGreaterThan(0);
  });

  it("uses exact paths, strict bearer parsing and plain HTTP errors while preserving SDK replies", async () => {
    const strict = await start({ requestProfile: "strict" });
    const defaults = await start();
    const fetchInit = (handle: StreamableHttpHandle, authorization: string, path = "/mcp") =>
      raw(handle, { method: "POST", path, body: initializeBody, headers: { ...jsonHeaders, authorization } });
    const unauthorized = await fetchInit(strict, `Bearer  ${TOKEN}`);
    expect(unauthorized).toMatchObject({
      status: 401, body: "Unauthorized",
      headers: { "www-authenticate": "Bearer", "content-type": "text/plain; charset=utf-8", connection: "close" },
    });
    expect(await fetchInit(defaults, `Bearer  ${TOKEN}`, "/mcp?query=1")).toMatchObject({ status: 200 });
    expect(await fetchInit(strict, auth.authorization, "/mcp?query=1")).toMatchObject({ status: 404, body: "Not found" });
    expect(await raw(strict, { path: "/healthz" })).toMatchObject({
      status: 200, body: '{"status":"ok"}', headers: { "content-type": "application/json" },
    });
    expect(await raw(strict, { path: "/healthz?query=1" })).toMatchObject({ status: 404, body: "Not found" });
    expect(await raw(strict, { method: "PUT", headers: auth })).toMatchObject({
      status: 405, body: "Method not allowed", headers: { allow: "GET, POST, DELETE" },
    });
    expect(await raw(strict, { method: "POST", headers: jsonHeaders, body: "{" })).toMatchObject({
      status: 400, body: "Invalid JSON", headers: { "content-type": "text/plain; charset=utf-8" },
    });
    const initialized = await fetchInit(strict, `bEaReR ${TOKEN}`);
    expect(initialized.status).toBe(200);
    expect(JSON.parse(initialized.body)).toMatchObject({ jsonrpc: "2.0", id: 1, result: {} });
    const invalid = await raw(strict, {
      method: "POST", headers: { ...jsonHeaders, accept: "application/json", "mcp-session-id": sessionIdOf(initialized) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(invalid.status).toBe(406);
    expect(JSON.parse(invalid.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
    expect(await raw(defaults, { method: "POST", headers: jsonHeaders, body: "{" })).toMatchObject({
      status: 400, body: '{"error":"Invalid JSON request body"}', headers: { "content-type": "application/json; charset=utf-8" },
    });
  });
});

describe("stateless mode", () => {
  it("serves a request with a fresh server each time and no session id", async () => {
    let created = 0;
    const handle = await start({
      stateless: true,
      createServer: () => {
        created += 1;
        return makeServer();
      },
    });
    const call = () =>
      raw(handle, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const first = await call();
    const second = await call();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers["mcp-session-id"]).toBeUndefined();
    expect(created).toBe(2);
    expect(JSON.parse(first.body).result.tools[0].name).toBe("echo");
  });

  it("answers 405 to GET and DELETE", async () => {
    const handle = await start({ stateless: true });
    for (const method of ["GET", "DELETE"]) {
      const res = await raw(handle, { method, headers: auth });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
    }
  });
});
