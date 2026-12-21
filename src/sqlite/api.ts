import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import express, { type ErrorRequestHandler } from "express";
import { GraphQueryError, operations, querySqlite } from "./query.js";

export async function generateApiKey(path: string) {
  await writeFile(path, randomBytes(32).toString("base64url") + "\n", { flag: "wx", mode: 0o600 });
}

export async function readApiKey(file?: string) {
  if (file && process.env.MOO_CODE_GRAPH_API_KEY) throw new Error("Configure only one graph key source.");
  return file ? (await readFile(file, "utf8")).trim() : process.env.MOO_CODE_GRAPH_API_KEY;
}

export async function serveGraphApi(options: { database: string; apiKey?: string; port?: number }) {
  if (!options.apiKey || !/^[A-Za-z0-9_-]{43}$/.test(options.apiKey)) {
    throw new Error("A graph API key is required. Generate one with keygen --out <file>.");
  }
  const expected = Buffer.from("Bearer " + options.apiKey);
  await querySqlite(options.database, "status");
  // Keep this listener independent of the unauthenticated local web reports.
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "4kb", inflate: false }));
  for (const operation of operations) {
    const route = app.route("/v1/" + operation);
    route[operation === "status" ? "get" : "post"](async (req, res) => {
      if (operation !== "status" && !req.is("application/json")) {
        res.status(415).json({ error: "Expected application/json." });
        return;
      }
      const result = await querySqlite(options.database, operation, req.body);
      res.json(result);
    });
  }
  app.use((_req, res) => { res.status(404).json({ error: "Unknown graph route." }); });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof GraphQueryError) res.status(error.status).json({ error: error.message });
    else if (error.status === 413) res.status(413).json({ error: "Request too large." });
    else if (error.status === 400 || error.status === 415) res.status(error.status).json({ error: "Invalid request body." });
    else res.status(503).json({ error: "Graph snapshot unavailable." });
  };
  app.use(errors);
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, app);
  server.listen(options.port ?? 8788, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind graph API.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}
