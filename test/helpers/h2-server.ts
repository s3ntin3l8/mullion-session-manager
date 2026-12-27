// A local TLS server that offers both h2 and http/1.1 and answers with the
// protocol the request arrived over: "1.1" or "2.0".

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

export interface H2Server {
  url: string;
  key: Buffer;
  cert: string;
  close(): Promise<void>;
}

/**
 * With `trust`, the self-signed certificate is added to the default CA list,
 * which leaves certificate validation on; close() removes it again.
 */
export async function startH2Server({ trust = true } = {}): Promise<H2Server> {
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
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath, "utf8");
  const server = createSecureServer({ allowHTTP1: true, key, cert }, (req, res) =>
    res.end(req.httpVersion),
  );
  rmSync(dir, { recursive: true, force: true });
  const defaultCAs = tls.getCACertificates("default");
  if (trust) tls.setDefaultCACertificates([...defaultCAs, cert]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    key,
    cert,
    url: `https://localhost:${(server.address() as AddressInfo).port}/`,
    async close() {
      if (trust) tls.setDefaultCACertificates(defaultCAs);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
