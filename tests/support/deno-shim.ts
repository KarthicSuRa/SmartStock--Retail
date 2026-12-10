// Minimal Deno globals so Edge Function modules can be imported under Node for
// unit tests. Deno.serve is a no-op (handlers are not started); Deno.env reads
// process.env.
const g = globalThis as unknown as { Deno?: unknown };
if (!g.Deno) {
  g.Deno = {
    serve: () => ({ finished: Promise.resolve(), shutdown: async () => {} }),
    env: {
      get: (k: string) => process.env[k],
      toObject: () => ({ ...process.env }),
    },
  };
}
