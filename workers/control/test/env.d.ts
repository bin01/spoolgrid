import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Injected by vitest.config.ts; never present in a deployed Worker. */
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
