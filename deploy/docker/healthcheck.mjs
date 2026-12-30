// The image's HEALTHCHECK (deploy/docker/Dockerfile): UmbraDB's /health/ready on its admin endpoints, at the address
// umbradb.config.ts listens on (UMBRADB_LISTEN_ADMIN, default 0.0.0.0:8081; a wildcard host is reached on loopback).
// Ready, not live: a refused or halted process stays live by design, and that is the state worth reporting.
const address = process.env.UMBRADB_LISTEN_ADMIN || "0.0.0.0:8081";
const colon = address.lastIndexOf(":");
const host = address.slice(0, colon).replace(/^\[(.*)\]$/, "$1");
const port = address.slice(colon + 1);
const target = host === "" || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
const url = `http://${target.includes(":") ? `[${target}]` : target}:${port}/health/ready`;

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) console.error(`${url}: HTTP ${response.status} ${await response.text()}`);
  process.exit(response.ok ? 0 : 1);
} catch (error) {
  console.error(`${url}: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
