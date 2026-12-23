// The protocol fetch() negotiates (#4185). Only a real TLS handshake shows it,
// so these run against a local server that offers both h2 and http/1.1. The
// server's self-signed certificate is added to the default CA list, which
// leaves certificate validation on.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer, type Http2SecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { installOutboundDispatcher } from "../../src/services/outbound-http.js";
import { closePinnedConnectors, getPinnedDispatcher } from "../../src/services/pinned-connect.js";

let server: Http2SecureServer;
let url: string;
let defaultCAs: string[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "mullion-outbound-http-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      ..."req -x509 -nodes -days 1 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1".split(" "),
      ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
      ...["-keyout", keyPath, "-out", certPath],
    ],
    { stdio: "ignore" },
  );
  const cert = readFileSync(certPath, "utf8");
  server = createSecureServer(
    { allowHTTP1: true, key: readFileSync(keyPath), cert },
    // Answers with the protocol the request arrived over: "1.1" or "2.0".
    (req, res) => res.end(req.httpVersion),
  );
  rmSync(dir, { recursive: true, force: true });
  defaultCAs = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...defaultCAs, cert]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `https://localhost:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  tls.setDefaultCACertificates(defaultCAs);
  await new Promise((resolve) => server.close(resolve));
});

describe("outbound fetch protocol", () => {
  it("uses HTTP/1.1 once the global dispatcher is installed", async () => {
    const previous = getGlobalDispatcher();
    const agent = installOutboundDispatcher();
    try {
      const res = await fetch(url);
      expect(await res.text()).toBe("1.1");
    } finally {
      setGlobalDispatcher(previous);
      await agent.close();
    }
  });

  it("uses HTTP/1.1 through a pinned dispatcher", async () => {
    const dispatcher = getPinnedDispatcher({ allowLoopback: true, allowPrivate: true });
    try {
      const res = await fetch(url, { dispatcher } as RequestInit);
      expect(await res.text()).toBe("1.1");
    } finally {
      await closePinnedConnectors();
    }
  });
});
