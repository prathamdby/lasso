import { readdir, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface BunFile extends Blob {
  exists: () => Promise<boolean>;
}

interface BunServer {
  readonly hostname: string;
  readonly port: number;
  readonly url: URL;
  stop: (closeActiveConnections?: boolean) => Promise<void>;
}

interface BunServeOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  hostname?: string;
  port?: number;
}

interface BunRuntime {
  file: (path: string) => BunFile;
  serve: (options: BunServeOptions) => BunServer;
}

declare const Bun: BunRuntime;

const DEFAULT_PORT = 4173;
const STRICT_CSP =
  "style-src 'self'; font-src 'none'; require-trusted-types-for 'script'";
const PAGES_ROOT = path.resolve(
  fileURLToPath(new URL("../tests/pages", import.meta.url))
);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const parsePort = (): number => {
  const raw = process.env.PORT ?? String(DEFAULT_PORT);
  const port = Number(raw);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `PORT must be an integer between 1 and 65535, got "${raw}"`
    );
  }

  return port;
};

const contentTypeFor = (filePath: string): string =>
  CONTENT_TYPES[path.extname(filePath).toLowerCase()] ??
  "application/octet-stream";

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const decodePathname = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

const resolveInsidePages = (pathname: string): string | null => {
  const relativePath = pathname.replace(/^\/+/u, "");
  const target = path.resolve(PAGES_ROOT, relativePath);
  const insideRoot =
    target === PAGES_ROOT || target.startsWith(`${PAGES_ROOT}${path.sep}`);

  return insideRoot ? target : null;
};

const applyFixtureHeaders = (headers: Headers, pathname: string): void => {
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");

  if (pathname === "/strict-csp.html") {
    headers.set("content-security-policy", STRICT_CSP);
  }

  if (pathname === "/bench" || pathname.startsWith("/bench/")) {
    headers.set("cross-origin-opener-policy", "same-origin");
    headers.set("cross-origin-embedder-policy", "require-corp");
  }
};

const notFound = (): Response =>
  new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

const badRequest = (): Response =>
  new Response("Bad request", {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

const methodNotAllowed = (): Response =>
  new Response("Method not allowed", {
    status: 405,
    headers: {
      allow: "GET, HEAD",
      "content-type": "text/plain; charset=utf-8",
    },
  });

const serveListing = async (request: Request): Promise<Response> => {
  const entries = await readdir(PAGES_ROOT, { withFileTypes: true });
  const fixtures = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".html"))
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));
  const rows = fixtures
    .map(
      (name) =>
        `<li><a href="/${encodeURIComponent(name)}">${escapeHtml(name)}</a></li>`
    )
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Lasso fixtures</title>
  </head>
  <body>
    <h1>Lasso fixtures</h1>
    <ul>
${rows}
    </ul>
  </body>
</html>`;
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "text/html; charset=utf-8",
  });

  if (request.method === "HEAD") {
    return new Response(null, { headers });
  }

  return new Response(html, { headers });
};

const serveFile = async (
  request: Request,
  pathname: string
): Promise<Response> => {
  const lookupPath = pathname.endsWith("/")
    ? `${pathname}index.html`
    : pathname;
  const target = resolveInsidePages(lookupPath);

  if (target === null) {
    return notFound();
  }

  const info = await stat(target).catch(() => null);

  if (info === null || !info.isFile()) {
    return notFound();
  }

  const headers = new Headers({
    "content-type": contentTypeFor(target),
  });
  applyFixtureHeaders(headers, pathname);
  if (request.method === "HEAD") {
    return new Response(null, { headers });
  }

  return new Response(Bun.file(target), { headers });
};

const handleRequest = async (request: Request): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed();
  }

  const url = new URL(request.url);
  const pathname = decodePathname(url.pathname);

  if (pathname === null) {
    return badRequest();
  }

  if (pathname === "/") {
    return await serveListing(request);
  }

  return await serveFile(request, pathname);
};

const lanAddresses = (): string[] => {
  const addresses: string[] = [];

  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === "IPv4" && !info.internal) {
        addresses.push(info.address);
      }
    }
  }

  return addresses;
};

const printStartup = (server: BunServer): void => {
  console.log(`Lasso fixture server: http://localhost:${server.port}/`);
  console.log(
    `Secure context checks: http://localhost:${server.port}/shutter.html`
  );

  for (const address of lanAddresses()) {
    console.log(
      `LAN insecure context: http://${address}:${server.port}/http.html`
    );
  }

  console.log("Fixtures:");
  console.log(`- http://localhost:${server.port}/strict-csp.html`);
  console.log(`- http://localhost:${server.port}/shutter.html`);
  console.log(`- http://localhost:${server.port}/tall-40k.html`);
  console.log(`- http://localhost:${server.port}/sticky.html`);
  console.log(`- http://localhost:${server.port}/lazy.html`);
  console.log(`- http://localhost:${server.port}/scroll-snap.html`);
  console.log(`- http://localhost:${server.port}/dialog.html`);
  console.log(`- http://localhost:${server.port}/rtl.html`);
};

const server = Bun.serve({
  fetch: handleRequest,
  hostname: "0.0.0.0",
  port: parsePort(),
});

printStartup(server);
