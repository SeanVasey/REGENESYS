import { readFileSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { handleAnalyze } from "./server/analyze.js";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

// Serves POST /api/analyze during `npm run dev` with the same handler the
// Vercel Function uses, so local dev needs no extra tooling. OPENAI_API_KEY is
// read on the dev server only; it is not VITE_-prefixed, so Vite never
// exposes it to client code.
function apiDevServer(apiKey) {
  return {
    name: "regenesys-api-dev",
    configureServer(server) {
      server.middlewares.use("/api/analyze", async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);

          const headers = {};
          for (const name of ["content-type", "origin", "host", "x-forwarded-for"]) {
            if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
          }
          const hasBody = !["GET", "HEAD"].includes(req.method);
          const request = new Request(`http://${req.headers.host}/api/analyze`, {
            method: req.method,
            headers,
            body: hasBody ? Buffer.concat(chunks) : undefined,
          });

          const response = await handleAnalyze(request, { apiKey });
          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          res.end(await response.text());
        } catch {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: { message: "Dev API handler failed." } }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Empty prefix loads every variable from .env for server-side use here.
  const env = loadEnv(mode, process.cwd(), "");

  return {
    plugins: [react(), apiDevServer(env.OPENAI_API_KEY || process.env.OPENAI_API_KEY)],
    define: {
      // Single source of truth for the version shown in the header badge and
      // footer — always matches package.json.
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    test: {
      globals: true,
      environment: "jsdom",
      setupFiles: "./src/test/setup.js",
      css: true,
    },
  };
});
