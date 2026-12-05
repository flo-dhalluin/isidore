# Implementation Plan: Tool Collections (Single Approval & Single Binding)

## Overview

When agents build integrations for an external service (e.g. a WebCal calendar), they typically author a set of related tools (`list_events`, `search_events`, `create_event`, etc.) that all require the same credentials (`WEBCAL_URL`, `WEBCAL_USER`, `WEBCAL_PASSWORD`).

This plan introduces **Tool Collections** (`col_<12hex>`) so that:
1. Agents can group related tools under one collection.
2. A human provides **one approval** to promote the entire tool set to global scope.
3. A human creates **one credential binding** for the collection, shared across all reviewed member tools.

---

## Security Invariant: Pinned Collection Snapshots

Per `docs/briefs/tool-plan.md`, binding a secret to a `command` tool is equivalent to handing that secret to whoever wrote the tool's source. Therefore, neither **approval** nor **credential binding** may blindly follow live collection membership or `current_version`:

- Each collection maintains a monotonically increasing `revision` (incremented whenever a member tool is added, removed, or updated).
- **Approval** pins `expected_revision` (preventing TOCTOU races between human review and approval).
- **Credential binding** pins `revision` **plus** an explicit snapshot `members: Record<tool_id, { version, source_sha256 }>`. If an agent later updates one tool or adds a new tool to the collection, untouched members continue working while new or modified members fail closed (receive no credentials) until a human reviews the diff and re-binds.

---

## Part 1: Data Model & Storage

### 1.1 Collection Registry (`isidore/src/tools.ts` or `isidore/src/collections.ts`)
Persist collections in `<stateDir>/collections/<id>.json` (or `<stateDir>/collections.json`, mode `0600`, service-only — never added to Landlock `--ro`/`--rx`):

```ts
export interface ToolCollection {
  id: string; // "col_" + 12 hex
  name: string; // ^[a-z][a-z0-9_-]{0,63}$
  description: string;
  scope: ToolScope; // "task" | "conversation" | "global"
  status: ToolStatus; // "active" | "disabled" | "pending_approval"
  owner_root_id: string | null;
  owner_task_id: string | null;
  required_credentials: string[];
  tool_ids: string[];
  revision: number; // 1-based, increments on member add/remove/update
  promotion_reason?: string;
}
```

Extend `ToolIndex` in `isidore/src/tools.ts`:
- Add optional `collection_id?: string` so each tool references its parent collection and `resolveFor()`, APIs, and UI can group tools by collection.
- Enforce that all member tools share the collection's `scope` and ownership.

### 1.2 Collection Credential Bindings (`isidore/src/credentials.ts`)
Add `CollectionCredentialBinding`:

```ts
export interface CollectionCredentialBinding {
  collection_id: string;
  /** Collection revision at the time of human review. */
  revision: number;
  /** Exact (version, source_sha256) of every member tool the human reviewed. */
  members: Record<string, { version: number; source_sha256: string }>;
  /** env var name -> credential key. */
  env: Record<string, string>;
  bound_by: "human";
  bound_at: string;
  note?: string;
}
```

- Store in `<stateDir>/credential-bindings.json` (mode `0600`) alongside per-tool `bindings`, migrating the existing flat `Record<string, CredentialBinding>` format on load.
- Update `CredentialStore.referencesCredential(key)` (used by `DELETE /api/credentials/:key`) to check both per-tool `bindings` and `collectionBindings`.

---

## Part 2: Agent Authoring Surface (`isidore/src/tools-mcp.ts`)

Add collection-aware MCP tools while keeping existing `tool_*` tools backwards-compatible:

1. **`collection_create`**:
   - Args: `name`, `description`, `required_credentials?`, `scope?` (defaults to `"conversation"`), and optional `tools?: ToolInput[]` (supports one-shot creation of a collection and all its tools, or creating an empty collection first).
   - Returns `{ collection, tools }`.
2. **`tool_create` (extended)**:
   - Add optional `collection_id` to `AUTHOR_ARGS` and `authorProperties`.
   - Verifies caller owns the collection and scopes match.
   - If the tool omits `required_credentials`, it inherits the collection's `required_credentials`.
   - Appends `tool.id` to `collection.tool_ids` and increments `collection.revision`.
3. **`tool_update` / `tool_remove` (extended)**:
   - Updating or removing a member tool increments `collection.revision` (and removes the tool from `collection.tool_ids` on `tool_remove`).
4. **`collection_request_promotion`**:
   - Args: `id`, `reason`.
   - Sets `collection.status = "pending_approval"` and transitions all member tools to `pending_approval` with `promotion_reason = reason`.
5. **`collection_list` / `collection_get`**:
   - Visibility follows `canSee` rules (own conversation's collections in any status + active globals).

---

## Part 3: Human Approval & Binding APIs

### 3.1 Collection Lifecycle & Single Approval (`isidore/src/tools-api.ts`)
- `GET /api/collections` and `GET /api/collections/:id` (returns collection + member indexes/manifests + binding status).
- `POST /api/collections/:id/approve` (body: `{ expected_revision?: number }`):
  - Shared `approveCollectionPromotion(registry, id, expectedRevision)` helper (reused by Telegram).
  - Pre-flight checks **all** members before mutating any:
    - `expected_revision === collection.revision` (409 on mismatch).
    - Every member is `pending_approval`.
    - `assertGlobalNameAvailable` for every member name, plus no intra-collection `mcpNamespaceKey` (`-`/`_`) collisions.
  - Atomically promotes all members to `active` + `global` + clears ownership, and marks the collection `active` + `global` + unowned.
- `POST /api/collections/:id/reject`: sets collection and all `pending_approval` members to `disabled`, preserving creator ownership so the agent can fix and re-submit.
- `POST /api/collections/:id/disable`, `enable`, and `DELETE /api/collections/:id`: bulk lifecycle operations (with binding garbage-collection on delete).

### 3.2 Single Credential Binding (`isidore/src/credentials-api.ts`)
- `GET /api/collections/:id/credentials`: returns `{ binding, stale, stale_members, current_revision }`.
- `PUT /api/collections/:id/credentials`:
  - Body: `{ expected_revision, env, note? }`.
  - Verifies `expected_revision === collection.revision` (409 on mismatch).
  - Snapshots `{ version: index.current_version, source_sha256: manifest.provenance.sha256 }` for every member in `collection.tool_ids`.
  - Validates `env` names via `validateCredentialEnvName` and writes one `CollectionCredentialBinding` + audit entry (`binding_put`).
- `DELETE /api/collections/:id/credentials`: removes the collection binding and audits `binding_delete`.

---

## Part 4: Execution-Time Resolution (`isidore/src/runner.ts` & `isidore/src/mcp-proxy.ts`)

Update `resolveBinding(manifest)` in `runner.ts` (and the equivalent lookup in `mcp-proxy.ts` for `mcp` tools):
1. Check for a direct per-tool binding first (backwards compatibility).
2. Otherwise, if `index.collection_id` is set, look up `credentials.getCollectionBinding(index.collection_id)`.
3. Enforce fail-closed checks:
   - `index.status === "active"`
   - `pinned = binding.members[manifest.id]` exists (rejects newly added, unreviewed tools)
   - `pinned.version === manifest.version && pinned.source_sha256 === manifest.provenance.sha256` (rejects updated, unreviewed tools)
   - All keys in `binding.env` exist in `credentials.json`.
4. On any mismatch, drop credentials for that tool and emit `binding_stale_drop` + task warning.

---

## Part 5: UI & Telegram

### 5.1 Web UI (`isidore/templates/tools.html`)
- Group tools with a `collection_id` inside a **Collection card** (ungrouped tools render as before).
- **Single Approval**: one `Approve Collection` / `Reject Collection` action bar at the top of the collection card, sending `expected_revision` and listing all member tools + versions.
- **Single Binding**: one `credential binding` form for the collection:
  - Lists the shared `required_credentials` env vars.
  - Renders the source files and `provenance.sha256` for **every** member tool inline (e.g. tabbed or collapsible per member) so the human can audit all code receiving the credentials before clicking **Save Collection Binding**.
  - Flags stale or unpinned members loudly (e.g. `create_event` updated to `v2` or `delete_event` not yet pinned) with per-member version diff links.

### 5.2 Telegram (`isidore/src/telegram.ts`)
- `/tools`: group pending/active collection tools under a single collection line (e.g. `col_abc123  webcal  rev 1 (3 tools: list_events, search_events, create_event)`).
- `/approve <col_id> [revision]`: calls `approveCollectionPromotion()` so a single command approves the entire tool set.

---

## Part 6: Verification Plan

Add unit and integration tests mirroring `isidore/test/tools.test.ts`, `tools-api.test.ts`, and `tools-mcp.test.ts`:
- Collection creation (one-shot `collection_create` with `tools` and incremental `tool_create` with `collection_id`), scope mismatch rejection, and ownership isolation.
- `approveCollectionPromotion`: atomic promotion of all members, `expected_revision` 409 guard, and rollback-free rejection on any member name collision.
- `CollectionCredentialBinding`: single bind applies to all pinned members in `runner.ts` / `mcp-proxy.ts`; `tool_update` on one member or adding a new member increments `revision` and fails closed for *only* the unreviewed member while untouched members continue working.
- `DELETE /api/credentials/:key` blocked when referenced by a collection binding (unless `?force=1`).
