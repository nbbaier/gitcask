import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll } from "vitest";
import worker from "../src/index.ts";

// The vitest-plugin pool resolves the worker's full module graph on the first
// fetch, which can exceed the default 5s test timeout (cold start). Warm the
// module graph up once per test file before any test starts.
beforeAll(async () => {
  const ctx = createExecutionContext();
  await worker.fetch(new Request("http://localhost/health"), env, ctx);
  await waitOnExecutionContext(ctx);
}, 30_000);
