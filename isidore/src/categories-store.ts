/**
 * Editable task-category configuration (web-UI profile editor).
 *
 * The bundled config (isidore/config/categories.json, or ISIDORE_CATEGORIES_FILE)
 * stays human-authored source; web-UI edits are persisted as a service-side
 * override at <stateDir>/categories.json (0600, atomic tmp+rename — same
 * pattern as ToolRegistry / CollectionRegistry). Workers never read this tree
 * (Landlock denies it) and the admin API is the only writer.
 *
 * Precedence at startup: state override > bundled/env config > disabled.
 * The store exposes the live config through get(); the runner, Telegram bot
 * and HTTP routes read it per use (CategoriesProvider), so a save takes effect
 * on the next turn without a restart. reset() drops the override and reverts
 * to the bundled config.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadCategories, parseCategoriesConfig, type CategoriesConfig } from "./categories.ts";

export interface CategoriesStoreOptions {
  /** Writable override path, typically <stateDir>/categories.json. */
  file: string;
  /** Bundled/env config loaded at startup; null when categories are disabled. */
  initial?: CategoriesConfig | null;
}

export class CategoriesStore {
  readonly file: string;
  private readonly initial: CategoriesConfig | null;
  private current: CategoriesConfig | null;

  constructor(options: CategoriesStoreOptions) {
    this.file = options.file;
    this.initial = options.initial ?? null;
    // An existing override is authoritative and must validate (fail fast at
    // startup, exactly like the bundled config).
    this.current = existsSync(this.file) ? loadCategories(this.file) : this.initial;
    if (this.current && existsSync(this.file)) {
      console.error(
        `isidore: categories override loaded from ${this.file} (${this.current.categories.length} categories, default ${this.current.default_category})`,
      );
    }
  }

  /** Live config; null when categories are disabled. */
  get(): CategoriesConfig | null {
    return this.current;
  }

  /** The bundled/env config the store fell back to (reset target). */
  get bundled(): CategoriesConfig | null {
    return this.initial;
  }

  /** True when a web-UI override file exists on disk. */
  get overridden(): boolean {
    return existsSync(this.file);
  }

  /**
   * Content revision of the live config (sha256 of its canonical JSON, null
   * when disabled). PUT callers pass it back as expected_revision so two
   * concurrent editors cannot silently overwrite each other (409).
   */
  revision(): string | null {
    if (!this.current) return null;
    return createHash("sha256").update(JSON.stringify(this.current)).digest("hex");
  }

  /**
   * Validate and persist a full replacement config. Validation runs BEFORE
   * any mutation or disk write, so a refused save changes nothing.
   */
  save(raw: unknown): CategoriesConfig {
    const config = parseCategoriesConfig(raw);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
    this.current = config;
    return config;
  }

  /** Drop the override and revert to the bundled/env config (may be null). */
  reset(): CategoriesConfig | null {
    rmSync(this.file, { force: true });
    this.current = this.initial;
    return this.current;
  }
}
