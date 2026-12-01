/**
 * Node 22's built-in `fetch` (undici) enforces a default 300_000 ms
 * `headersTimeout`. Approval waits block before the response headers are sent
 * for up to `MAX_APPROVAL_TIMEOUT_S` (600s), so a 301-600s wait would fail
 * client-side at 300s.
 *
 * Installing npm undici's fetch with a dispatcher whose headers/body timeouts
 * exceed the approval cap fixes BOTH wait paths that run inside the worker:
 *  - the declarative gate's `POST /api/approvals/:id/wait`
 *    (`requestToolApproval` in registry-extension.ts), and
 *  - Pi's MCP client (`POST /mcp/approvals`, StreamableHttpTransport), which
 *    reads `globalThis.fetch` when the transport is constructed.
 *
 * `undici.install()` is required: Node's built-in fetch ignores npm undici's
 * global dispatcher, and passing an npm `Agent` to it throws
 * `UND_ERR_INVALID_ARG`.
 */
import * as undici from "undici";
import { MAX_APPROVAL_TIMEOUT_S } from "./approvals.ts";

/** Headers/body timeout for the worker's HTTP dispatcher (approval cap + 60s). */
export const APPROVAL_WAIT_HTTP_TIMEOUT_MS = (MAX_APPROVAL_TIMEOUT_S + 60) * 1000;

let installed = false;

/** Idempotently install a dispatcher whose timeouts exceed the approval cap. */
export function configureWorkerHttpDispatcher(): void {
  if (installed) return;
  installed = true;
  try {
    const dispatcher = new undici.Agent({
      allowH2: false,
      headersTimeout: APPROVAL_WAIT_HTTP_TIMEOUT_MS,
      bodyTimeout: APPROVAL_WAIT_HTTP_TIMEOUT_MS,
      connect: { timeout: 30_000 },
    });
    undici.setGlobalDispatcher(dispatcher);
    // Make globalThis.fetch use undici's fetch (same dispatcher).
    undici.install?.();
  } catch (error) {
    // Never fail the task over a dispatcher tweak: the default fetch still
    // works for sub-300s waits, and the approval watchdog bounds the rest.
    console.error(
      `isidore: http dispatcher: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
