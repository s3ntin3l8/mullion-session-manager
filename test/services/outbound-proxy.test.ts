// Node's environment proxy with the HTTP/1.1 dispatchers (#4190): a local
// CONNECT proxy in front of a local TLS server that offers h2 and http/1.1.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { installOutboundDispatcher } from "../../src/services/outbound-http.js";
import {
  getGitHubConnectionState,
  githubFetch,
  resetGitHubConnectionForTests,
} from "../../src/services/github-connection.js";
import { startH2Server, type H2Server } from "../helpers/h2-server.js";

let origin: H2Server;
let proxy: Server;
let proxyUrl: string;
/** The `host:port` of every CONNECT the proxy received. */
let tunnels: string[];
let refuse: boolean;
const sockets = new Set<Socket>();

beforeAll(async () => {
  origin = await startH2Server();
  proxy = createServer();
  proxy.on("connect", (req, client: Socket, head) => {
    tunnels.push(req.url!);
    if (refuse) return client.destroy();
    const { port } = new URL(`http://${req.url}`);
    const upstream = connect(Number(port), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://user:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}`; // pragma: allowlist secret
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  await origin.close();
});

let previous: Dispatcher;
let installed: Dispatcher | undefined;

beforeEach(() => {
  tunnels = [];
  refuse = false;
  previous = getGlobalDispatcher();
  // Lower case wins in undici, so the host's own settings must not leak in.
  for (const name of ["http_proxy", "https_proxy", "no_proxy"]) vi.stubEnv(name, undefined);
  vi.stubEnv("HTTP_PROXY", proxyUrl);
  vi.stubEnv("HTTPS_PROXY", proxyUrl);
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("NODE_OPTIONS", "");
  vi.stubEnv("NODE_USE_ENV_PROXY", "1");
});

afterEach(async () => {
  setGlobalDispatcher(previous);
  await installed?.destroy();
  installed = undefined;
  vi.unstubAllEnvs();
  resetGitHubConnectionForTests();
});

/** Both kinds of outbound request, on dispatchers built from the current env. */
async function protocols(): Promise<string[]> {
  installed = installOutboundDispatcher();
  resetGitHubConnectionForTests();
  const plain = await (await fetch(origin.url)).text();
  const github = await (await githubFetch(origin.url)).text();
  return [plain, github];
}

const authority = () => new URL(origin.url).host;

describe("outbound requests with Node's environment proxy", () => {
  it("tunnels both kinds of request and speaks HTTP/1.1 to the origin", async () => {
    expect(await protocols()).toEqual(["1.1", "1.1"]);
    expect(tunnels).toEqual([authority(), authority()]);
  });

  it("reaches a NO_PROXY host directly, over HTTP/1.1", async () => {
    vi.stubEnv("NO_PROXY", "localhost");
    expect(await protocols()).toEqual(["1.1", "1.1"]);
    expect(tunnels).toEqual([]);
  });

  it("ignores the proxy variables while the option is off", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
    expect(await protocols()).toEqual(["1.1", "1.1"]);
    expect(tunnels).toEqual([]);
  });

  it.each([
    ["--use-env-proxy", true],
    ['"--use_env_proxy"', true],
    ["--use-env-proxy --no-use-env-proxy", false],
  ])("reads NODE_OPTIONS=%s", async (options, proxied) => {
    vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
    vi.stubEnv("NODE_OPTIONS", options);
    await protocols();
    expect(tunnels).toHaveLength(proxied ? 2 : 0);
  });

  it("reads --use-env-proxy from the command line", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
    process.execArgv.push("--use-env-proxy");
    try {
      await protocols();
    } finally {
      process.execArgv.pop();
    }
    expect(tunnels).toHaveLength(2);
  });

  it("still validates the origin's certificate through the tunnel", async () => {
    const untrusted = await startH2Server({ trust: false });
    try {
      installed = installOutboundDispatcher();
      resetGitHubConnectionForTests();
      for (const request of [fetch(untrusted.url), githubFetch(untrusted.url)]) {
        await expect(request).rejects.toMatchObject({
          cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
        });
      }
      expect(tunnels).toHaveLength(2);
    } finally {
      await untrusted.close();
    }
  });

  it("does not offer h2 to an https proxy", async () => {
    const negotiated: (string | false | null)[] = [];
    const tlsProxy = createTlsServer(
      { key: origin.key, cert: origin.cert, ALPNProtocols: ["h2", "http/1.1"] },
      (socket) => {
        negotiated.push(socket.alpnProtocol);
        socket.destroy();
      },
    );
    await new Promise<void>((resolve) => tlsProxy.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("HTTPS_PROXY", `https://localhost:${(tlsProxy.address() as AddressInfo).port}`);
    try {
      installed = installOutboundDispatcher();
      await expect(fetch(origin.url)).rejects.toThrow();
      expect(new Set(negotiated)).toEqual(new Set(["http/1.1"]));
    } finally {
      await new Promise((resolve) => tlsProxy.close(resolve));
    }
  });

  it("keeps using the proxy after the GitHub pool is replaced", async () => {
    resetGitHubConnectionForTests();
    refuse = true;
    for (let i = 0; i < 5; i++) await expect(githubFetch(origin.url)).rejects.toThrow();
    expect(getGitHubConnectionState().poolResets).toBe(1);

    refuse = false;
    tunnels = [];
    expect(await (await githubFetch(origin.url)).text()).toBe("1.1");
    expect(tunnels).toEqual([authority()]);
  });
});
