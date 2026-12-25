const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("ok") });
console.error(`fake sidecar listening on ${port}`);
