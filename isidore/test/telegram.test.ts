import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ApprovalStore, type ApprovalCreateInput } from "../src/approvals.ts";
import type { CategoriesConfig } from "../src/categories.ts";
import { CollectionRegistry, type ToolCollection } from "../src/collections.ts";
import { MAX_UPLOAD_BYTES } from "../src/limits.ts";
import { ModelCapabilities } from "../src/model-capabilities.ts";
import { TaskStore, createTask, type Task } from "../src/store.ts";
import { TelegramBot, deriveWebhookSecret, type TelegramOptions } from "../src/telegram.ts";
import { ToolRegistry, type ToolInput } from "../src/tools.ts";
import { uploadPath } from "../src/uploads.ts";

type Call = { method: string; body: any; raw?: Buffer };

interface FakeApiOptions {
  profilePhotosCount?: number;
  failMethods?: Set<string>;
}

/** A fake Bot API recording every call; getUpdates returns nothing after a short wait. */
async function fakeApi(
  files: Record<string, Buffer> = {},
  options: FakeApiOptions = {},
): Promise<{ server: Server; base: string; calls: Call[] }> {
  const calls: Call[] = [];
  const profilePhotosCount = options.profilePhotosCount ?? 0;
  const failMethods = options.failMethods ?? new Set<string>();
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    if (request.method === "GET" && url.includes("/file/bot")) {
      const idx = url.indexOf("/file/bot");
      const rest = url.slice(idx + "/file/bot".length);
      const slash = rest.indexOf("/");
      const filePath = slash === -1 ? "" : rest.slice(slash + 1);
      const data = files[filePath];
      if (!data) {
        response.statusCode = 404;
        response.end("not found");
        return;
      }
      response.statusCode = 200;
      response.setHeader("content-length", String(data.byteLength));
      response.end(data);
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      const rawBuf = Buffer.concat(chunks);
      const raw = rawBuf.toString("utf8");
      const method = url.split("?")[0].split("/").pop() ?? "";
      let body: any = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw; // multipart form (sendPhoto, setMyProfilePhoto)
        }
      }
      calls.push({ method, body, raw: rawBuf });
      if (failMethods.has(method)) {
        response.statusCode = 400;
        response.end(JSON.stringify({ ok: false, description: `${method} failed` }));
        return;
      }
      if (method === "getFile") {
        const fileId = String(body?.file_id ?? "");
        const filePath = `photos/${fileId}.bin`;
        const fileData = files[filePath];
        response.end(
          JSON.stringify({
            ok: true,
            result: {
              file_id: fileId,
              file_path: filePath,
              ...(fileData ? { file_size: fileData.byteLength } : {}),
            },
          }),
        );
        return;
      }
      const result =
        method === "getUpdates"
          ? []
          : method === "sendPhoto"
            ? { photo: [{ file_id: "logo-file" }] }
            : method === "getUserProfilePhotos"
              ? {
                  total_count: profilePhotosCount,
                  photos: profilePhotosCount > 0 ? [[{ file_id: "existing-avatar" }]] : [],
                }
              : true;
      setTimeout(() => response.end(JSON.stringify({ ok: true, result })), method === "getUpdates" ? 20 : 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}`, calls };
}

function stubs() {
  const created: string[] = [];
  const runner = {
    create: (prompt: string) => {
      created.push(prompt);
      return { id: `t_${created.length}` };
    },
    cancel: () => false,
  };
  return { created, runner: runner as any, store: { list: () => [], get: () => null } as any };
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), "condition not reached");
};

/** Assert every HTML tag is closed and none is left dangling. */
function assertBalancedTags(text: string): void {
  const stack: string[] = [];
  const re = /<(\/?)([a-z]+)(?:\s[^>]*)?>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const tag = match[2].toLowerCase();
    if (match[1] === "/") {
      assert.equal(stack.pop(), tag, `unbalanced </${tag}> in: ${text.slice(0, 200)}`);
    } else {
      stack.push(tag);
    }
  }
  assert.deepEqual(stack, [], `unclosed tags: ${stack.join(", ")}`);
}

test("webhook mode registers the webhook and handles authenticated updates", async () => {
  const api = await fakeApi();
  const { created, runner, store } = stubs();
  const bot = new TelegramBot("123:abc", runner, store, new Set(["42"]), {
    apiBase: api.base,
    webhookUrl: "https://example.com/telegram/webhook",
  });
  try {
    assert.equal(bot.mode, "webhook");
    await bot.run();
    const secret = deriveWebhookSecret("123:abc");
    assert.match(secret, /^[A-Za-z0-9_-]{1,256}$/);
    assert.deepEqual(
      api.calls.map((c) => c.method),
      ["setWebhook", "getUserProfilePhotos", "setMyProfilePhoto"],
    );
    assert.equal(api.calls[0].body.url, "https://example.com/telegram/webhook");
    assert.equal(api.calls[0].body.secret_token, secret);
    assert.deepEqual(api.calls[1].body, { user_id: 123, limit: 1 });
    const avatarForm = String(api.calls[2].body);
    assert.match(avatarForm, /name="photo"\r\n\r\n\{"type":"static","photo":"attach:\/\/profile_photo"\}/);
    assert.match(avatarForm, /name="profile_photo"; filename="loutre-tete\.jpg"/);
    assert.match(avatarForm, /Content-Type: image\/jpeg/);
    const expectedJpg = readFileSync(join(import.meta.dirname, "..", "templates", "loutre-tete.jpg"));
    assert.ok(api.calls[2].raw?.includes(expectedJpg), "setMyProfilePhoto payload must contain loutre-tete.jpg bytes");

    const update = { update_id: 7, message: { chat: { id: 42 }, text: "hello" } };
    assert.equal(bot.handleWebhook("wrong", update), false);
    assert.equal(bot.handleWebhook(undefined, update), false);
    assert.equal(created.length, 0);

    assert.equal(bot.handleWebhook(secret, update), true);
    await until(() => created.length === 1);
    assert.equal(created[0], "hello");
    await until(() => api.calls.some((c) => c.method === "sendMessage"));

    // A redelivered update is acknowledged but not run twice.
    assert.equal(bot.handleWebhook(secret, update), true);
    // A chat outside the allow-list is ignored.
    assert.equal(bot.handleWebhook(secret, { update_id: 8, message: { chat: { id: 9 }, text: "x" } }), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(created.length, 1);
  } finally {
    await bot.stop();
    api.server.close();
  }
});

test("polling mode clears any webhook, then long-polls", async () => {
  const api = await fakeApi();
  const { runner, store } = stubs();
  const bot = new TelegramBot("123:abc", runner, store, new Set(), { apiBase: api.base, pollTimeout: 0 });
  try {
    assert.equal(bot.mode, "polling");
    const running = bot.run();
    await until(() => api.calls.some((c) => c.method === "getUpdates"));
    assert.deepEqual(
      api.calls.slice(0, 3).map((c) => c.method),
      ["deleteWebhook", "getUserProfilePhotos", "setMyProfilePhoto"],
    );
    await bot.stop();
    await running;
  } finally {
    api.server.close();
  }
});

test("profile photo setup skips upload when bot already has an avatar and tolerates API errors", async () => {
  // Already has an avatar -> getUserProfilePhotos returns total_count: 1, no setMyProfilePhoto call.
  {
    const api = await fakeApi({}, { profilePhotosCount: 1 });
    const { runner, store } = stubs();
    const bot = new TelegramBot("123:abc", runner, store, new Set(), {
      apiBase: api.base,
      webhookUrl: "https://example.com/telegram/webhook",
    });
    try {
      await bot.run();
      assert.deepEqual(
        api.calls.map((c) => c.method),
        ["setWebhook", "getUserProfilePhotos"],
      );
    } finally {
      await bot.stop();
      api.server.close();
    }
  }

  // setMyProfilePhoto failure does not block webhook startup or polling.
  {
    const api = await fakeApi({}, { failMethods: new Set(["setMyProfilePhoto"]) });
    const { runner, store } = stubs();
    const bot = new TelegramBot("123:abc", runner, store, new Set(), {
      apiBase: api.base,
      pollTimeout: 0,
    });
    try {
      const running = bot.run();
      await until(() => api.calls.some((c) => c.method === "getUpdates"));
      assert.deepEqual(
        api.calls.slice(0, 3).map((c) => c.method),
        ["deleteWebhook", "getUserProfilePhotos", "setMyProfilePhoto"],
      );
      await bot.stop();
      await running;
    } finally {
      api.server.close();
    }
  }
});

async function withBot(
  run: (ctx: {
    bot: TelegramBot;
    store: TaskStore;
    registry: ToolRegistry;
    approvals: ApprovalStore;
    api: Awaited<ReturnType<typeof fakeApi>>;
    secret: string;
  }) => Promise<void>,
  extraOptions: Partial<TelegramOptions> = {},
  allowedChats = new Set(["42"]),
): Promise<void> {
  const api = await fakeApi();
  const dir = mkdtempSync(join(tmpdir(), "isidore-telegram-"));
  const store = new TaskStore(dir, 10_000);
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const approvals = new ApprovalStore(join(dir, "state"));
  const runner = {
    create: (prompt: string, overrides: Partial<Task> = {}) => {
      const task = createTask(prompt, overrides);
      store.add(task);
      return task;
    },
    cancel: () => false,
  };
  const bot = new TelegramBot("123:abc", runner as any, store, allowedChats, {
    apiBase: api.base,
    webhookUrl: "https://example.com/telegram/webhook",
    registry,
    approvals,
    ...extraOptions,
  });
  try {
    await run({ bot, store, registry, approvals, api, secret: deriveWebhookSecret("123:abc") });
  } finally {
    await bot.stop();
    api.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Seed a pending global collection + its pending member tools directly. */
function seedPendingCollection(
  registry: ToolRegistry,
  collections: CollectionRegistry,
  name: string,
  members: string[],
): { collection: ToolCollection; toolIds: string[] } {
  const toolIds = members.map(
    (member) => registry.create(toolInput(member), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" }).id,
  );
  const collection = collections.create(
    { name, description: `collection ${name}` },
    { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" },
    { toolIds },
  );
  for (const toolId of toolIds) registry.setCollection(toolId, collection.id);
  collections.requestPromotion(collection.id, "useful for every conversation");
  return { collection, toolIds };
}

const finish = (store: TaskStore, task: Task, output = "done"): Task => {
  task.status = "succeeded";
  task.exit_code = 0;
  task.output = output;
  store.update(task);
  return task;
};

async function withCollectionBot(
  run: (ctx: {
    bot: TelegramBot;
    store: TaskStore;
    registry: ToolRegistry;
    collections: CollectionRegistry;
    approvals: ApprovalStore;
    api: Awaited<ReturnType<typeof fakeApi>>;
    secret: string;
  }) => Promise<void>,
): Promise<void> {
  const api = await fakeApi();
  const dir = mkdtempSync(join(tmpdir(), "isidore-telegram-col-"));
  const store = new TaskStore(join(dir, "tasks"), 10_000);
  const registry = new ToolRegistry(join(dir, "tools"), {});
  const collections = new CollectionRegistry(join(dir, "collections"));
  const approvals = new ApprovalStore(join(dir, "state"));
  const runner = {
    create: (prompt: string, overrides: Partial<Task> = {}) => {
      const task = createTask(prompt, overrides);
      store.add(task);
      return task;
    },
    cancel: () => false,
  };
  const bot = new TelegramBot("123:abc", runner as any, store, new Set(["42"]), {
    apiBase: api.base,
    webhookUrl: "https://example.com/telegram/webhook",
    registry,
    collections,
    approvals,
  });
  try {
    await run({ bot, store, registry, collections, approvals, api, secret: deriveWebhookSecret("123:abc") });
  } finally {
    await bot.stop();
    api.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

let updateId = 100;
const message = (text: string, replyTo?: { fromId: number; text: string }) => ({
  update_id: updateId++,
  message: {
    chat: { id: 42 },
    text,
    ...(replyTo ? { reply_to_message: { from: { id: replyTo.fromId, is_bot: true }, text: replyTo.text } } : {}),
  },
});

test("a reply to a task message becomes a follow-up of its conversation", async () => {
  await withBot(async ({ bot, store, api, secret }) => {
    const first = finish(store, createTask("first", { origin: "telegram:42" }));
    const second = finish(store, createTask("second", { origin: "telegram:42", parent_id: first.id, thread_id: first.id }));

    // Replying to the first turn still continues after the latest one.
    bot.handleWebhook(secret, message("and then?", { fromId: 123, text: `${first.id}  succeeded\nfirst` }));
    await until(() => store.list(10).length === 3);
    const next = store.list(10).find((task) => task.prompt === "and then?")!;
    assert.equal(next.thread_id, first.id);
    assert.equal(next.parent_id, second.id);
    assert.equal(next.origin, "telegram:42");
    await until(() => api.calls.some((c) => c.method === "sendMessage" && /follow-up of/.test(c.body.text)));

    // While a turn runs, a reply is refused instead of queued.
    bot.handleWebhook(secret, message("more", { fromId: 123, text: `Queued ${next.id}` }));
    await until(() => api.calls.some((c) => c.method === "sendMessage" && /still running/.test(c.body.text)));
    assert.equal(store.list(10).length, 3);

    // /new <prompt> starts a new conversation even while another turn is running.
    bot.handleWebhook(secret, message("/new fresh", { fromId: 999, text: `${first.id}` }));
    await until(() => store.list(10).some((task) => task.prompt === "fresh"));
    assert.equal(store.list(10).find((task) => task.prompt === "fresh")!.thread_id, null);
  });
});

test("plain messages continue the current conversation unless /new is issued", async () => {
  await withBot(async ({ bot, store, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");

    // 1. First plain message in an empty chat starts a new conversation.
    bot.handleWebhook(secret, message("hello"));
    await until(() => store.list(10).length === 1);
    const t1 = store.list(10).find((t) => t.prompt === "hello")!;
    assert.equal(t1.thread_id, null);
    assert.equal(t1.parent_id, null);
    finish(store, t1, "hi there");

    // A scheduled task in the same chat does not hijack the user's conversation.
    const sched = finish(store, createTask("cron", { origin: "telegram:42", schedule_id: "s_1" }), "cron out");

    // 2. Second plain message (no reply_to_message) is a follow-up of t1, not sched.
    bot.handleWebhook(secret, message("how are you?"));
    await until(() => store.list(10).some((t) => t.prompt === "how are you?"));
    const t2 = store.list(10).find((t) => t.prompt === "how are you?")!;
    assert.equal(t2.thread_id, t1.id);
    assert.equal(t2.parent_id, t1.id);
    assert.notEqual(t2.parent_id, sched.id);
    finish(store, t2, "good");

    // 3. Third plain message continues the same thread after t2.
    bot.handleWebhook(secret, message("great"));
    await until(() => store.list(10).some((t) => t.prompt === "great"));
    const t3 = store.list(10).find((t) => t.prompt === "great")!;
    assert.equal(t3.thread_id, t1.id);
    assert.equal(t3.parent_id, t2.id);
    finish(store, t3, "yep");

    // 4. /new without a prompt resets the conversation; the next message starts fresh.
    bot.handleWebhook(secret, message("/new"));
    await until(() => sent().some((c) => /Started a new conversation/.test(c.body.text)));
    bot.handleWebhook(secret, message("topic two"));
    await until(() => store.list(10).some((t) => t.prompt === "topic two"));
    const t4 = store.list(10).find((t) => t.prompt === "topic two")!;
    assert.equal(t4.thread_id, null);
    assert.equal(t4.parent_id, null);
    finish(store, t4, "ok");

    // 5. Next plain message follows up on topic two.
    bot.handleWebhook(secret, message("more on topic two"));
    await until(() => store.list(10).some((t) => t.prompt === "more on topic two"));
    const t5 = store.list(10).find((t) => t.prompt === "more on topic two")!;
    assert.equal(t5.thread_id, t4.id);
    assert.equal(t5.parent_id, t4.id);
    finish(store, t5, "done");

    // 6. /new <prompt> immediately starts another new conversation.
    bot.handleWebhook(secret, message("/new topic three"));
    await until(() => store.list(10).some((t) => t.prompt === "topic three"));
    const t6 = store.list(10).find((t) => t.prompt === "topic three")!;
    assert.equal(t6.thread_id, null);
    assert.equal(t6.parent_id, null);
  });
});

test("notify posts each finished task once, only to allowed chats", async () => {
  await withBot(async ({ bot, store, api }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const task = createTask("p", { origin: "telegram:42", schedule_id: "s_1" });
    store.add(task);
    await bot.notify(task);
    assert.equal(sent().length, 0);

    finish(store, task, "x".repeat(5_000));
    await bot.notify(task);
    await bot.notify(task);
    assert.equal(sent().length, 2); // one result, split in two parts
    assert.equal(sent()[0].body.parse_mode, "HTML");
    assert.match(sent()[0].body.text, /\[schedule s_1\]/);
    assert.match(sent()[1].body.text, new RegExp(`^${task.id} \\(2/2\\)`));

    const foreign = finish(store, createTask("q", { origin: "telegram:666" }));
    await bot.notify(foreign);
    assert.equal(sent().length, 2);
  });
});

test("/start sends the logo with the formatted help caption", async () => {
  await withBot(async ({ bot, api, secret }) => {
    const photos = () => api.calls.filter((c) => c.method === "sendPhoto");
    bot.handleWebhook(secret, message("/start"));
    await until(() => photos().length === 1);
    const form = String(photos()[0].body);
    assert.match(form, /name="caption"/);
    assert.match(form, /isidore - spawn isolated Pi tasks/);
    assert.match(form, /name="parse_mode"\r\n\r\nHTML/);
    assert.match(form, /filename="loutre-tete\.png"/);
    assert.ok(!api.calls.some((c) => c.method === "sendMessage"));

    // handleWebhook is fire-and-forget, so the request is already recorded in
    // api.calls before the response is parsed. Wait for the first sendLogo to
    // complete and cache the file_id, otherwise the second /start races the
    // first upload and re-uploads the file.
    await until(() => (bot as unknown as { logoFileId: string | null }).logoFileId === "logo-file");

    // The uploaded logo's file_id is reused instead of uploading it again.
    bot.handleWebhook(secret, message("/start"));
    await until(() => photos().length === 2);
    const second = String(photos()[1].body);
    assert.match(second, /logo-file/);
    assert.doesNotMatch(second, /filename="loutre-tete\.png"/);
  });
});

test("task output is rendered with Telegram HTML formatting", async () => {
  await withBot(async ({ bot, store, api }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const output = [
      "# Report",
      "",
      "Some **bold** and _italic_ and ~~gone~~ text with [a link](https://example.com/a?b=1&c=2).",
      "",
      "`inline <code>` stays escaped.",
      "",
      "```ts",
      "const x = a < b && b > c;",
      "```",
      "",
      "> quoted",
      "",
      "- first",
    ].join("\n");
    const task = finish(store, createTask("markdown", { origin: "telegram:42" }), output);
    store.add(task);
    await bot.notify(task);
    await until(() => sent().length === 1);
    const body = sent()[0].body;
    assert.equal(body.parse_mode, "HTML");
    assert.match(body.text, /<b>Report<\/b>/);
    assert.match(body.text, /<b>bold<\/b>/);
    assert.match(body.text, /<i>italic<\/i>/);
    assert.match(body.text, /<s>gone<\/s>/);
    assert.match(body.text, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2">a link<\/a>/);
    assert.match(body.text, /<code>inline &lt;code&gt;<\/code>/);
    assert.match(body.text, /<pre><code class="language-ts">\nconst x = a &lt; b &amp;&amp; b &gt; c;\n<\/code><\/pre>/);
    assert.match(body.text, /<blockquote>quoted<\/blockquote>/);
    assert.match(body.text, /• first/);
  });
});

test("a long fenced code block splits into balanced code messages", async () => {
  await withBot(async ({ bot, store, api }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const output = ["```ts", ...Array(2_000).fill("let x = 1;"), "```"].join("\n");
    const task = finish(store, createTask("code", { origin: "telegram:42" }), output);
    store.add(task);
    await bot.notify(task);
    const bodies = sent().map((call) => call.body.text);
    assert.ok(bodies.length > 1, "expected the result to be split");
    for (const text of bodies) {
      assert.match(text, /<pre><code class="language-ts">/);
      assert.match(text, /<\/code><\/pre>/);
    }
    assert.match(bodies[1], new RegExp(`^${task.id} \\(2/`));
  });
});

const toolInput = (name: string): ToolInput => ({
  name,
  kind: "command",
  description: `telegram test tool ${name}`,
  input_schema: { type: "object", properties: {} },
  command: { argv: ["echo", "hi"], files: { "run.sh": "#!/bin/sh\necho hi\n" } },
});

test("/tools lists pending promotions + active globals; /approve uses the shared approval path", async () => {
  await withBot(async ({ bot, registry, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    // A pending global (agent-authored), an active global (human-authored),
    // and an active conversation tool that must NOT be listed.
    const pending = registry.create(toolInput("pendingtool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    registry.requestPromotion(pending.id, "useful for every conversation");
    const global = registry.create(toolInput("globaltool"), { scope: "global", rootId: null, taskId: null, origin: "human" });
    const conv = registry.create(toolInput("convtool"), { scope: "conversation", rootId: "t_a", taskId: "t_a", origin: "task" });
    assert.equal(pending.status, "pending_approval");

    bot.handleWebhook(secret, message("/tools"));
    await until(() => sent().length === 1);
    const listing = sent()[0].body.text;
    assert.match(listing, /Pending approval/);
    assert.ok(listing.includes(pending.id));
    assert.ok(listing.includes("pendingtool"));
    assert.match(listing, /useful for every conversation/);
    assert.ok(listing.includes(global.id));
    assert.ok(listing.includes("globaltool"));
    assert.ok(!listing.includes(conv.id));
    assert.match(listing, /\/approve &lt;id&gt;/);

    // /approve without an id shows usage; unknown ids are refused.
    bot.handleWebhook(secret, message("/approve"));
    await until(() => sent().length === 2);
    assert.match(sent()[1].body.text, /Usage: \/approve &lt;tool-id&gt;/);
    bot.handleWebhook(secret, message("/approve tl_nope"));
    await until(() => sent().length === 3);
    assert.match(sent()[2].body.text, /Not approved: unknown tool/);

    // The real approval: name + version echoed BEFORE applying, then the
    // active + global result with ownership cleared.
    bot.handleWebhook(secret, message(`/approve ${pending.id}`));
    await until(() => sent().length === 5);
    assert.match(sent()[3].body.text, new RegExp(`Approving pendingtool v1 \\(${pending.id}\\)`));
    assert.match(sent()[4].body.text, new RegExp(`Approved ${pending.id} \\(pendingtool v1\\)`));
    const index = registry.getIndex(pending.id)!;
    assert.equal(index.status, "active");
    assert.equal(index.scope, "global");
    assert.equal(index.owner_root_id, null);
    assert.equal(index.owner_task_id, null);
    assert.equal(index.promotion_reason, undefined);
    // Approving a non-pending tool is refused (after the same echo).
    bot.handleWebhook(secret, message(`/approve ${global.id}`));
    await until(() => sent().length === 7);
    assert.match(sent()[5].body.text, /Approving globaltool v1/);
    assert.match(sent()[6].body.text, /Not approved.*not pending_approval/);
  });
});

test("/approve pins the reviewed version: a tool_update during the announcement is refused", async () => {
  await withBot(async ({ bot, registry, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const pending = registry.create(toolInput("racetool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    registry.requestPromotion(pending.id, "race");
    assert.equal(registry.getIndex(pending.id)?.current_version, 1);

    // Interpose on the announcement send: simulate a concurrent tool_update
    // landing in the TOCTOU window before approvePromotion runs.
    const realPost = (bot as unknown as { post: (...args: unknown[]) => Promise<boolean> }).post.bind(bot);
    let bumped = false;
    (bot as unknown as { post: (...args: unknown[]) => Promise<boolean> }).post = async (...args: unknown[]) => {
      const result = await realPost(...args);
      if (!bumped && String(args[1] ?? "").includes("Approving")) {
        bumped = true;
        registry.update(pending.id, toolInput("racetool"));
      }
      return result;
    };

    bot.handleWebhook(secret, message(`/approve ${pending.id}`));
    await until(() => sent().length >= 2);
    assert.match(sent()[1].body.text, /Not approved.*now at version 2/);
    // The unreviewed version must NOT have been activated.
    assert.equal(registry.getIndex(pending.id)?.status, "pending_approval");
    assert.equal(registry.getIndex(pending.id)?.current_version, 2);
  });
});

test("/approve accepts an explicit version and rejects a stale one", async () => {
  await withBot(async ({ bot, registry, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const pending = registry.create(toolInput("versiontool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    registry.requestPromotion(pending.id, "v");
    // Bump the pending tool to v2 while it is still awaiting review.
    registry.update(pending.id, toolInput("versiontool"));
    assert.equal(registry.getIndex(pending.id)?.current_version, 2);
    // Pinning the reviewed v1 is refused (409 mismatch via approvePromotion).
    bot.handleWebhook(secret, message(`/approve ${pending.id} 1`));
    await until(() => sent().length >= 2);
    assert.match(sent()[1].body.text, /Not approved.*reviewed version 1/);
    assert.equal(registry.getIndex(pending.id)?.status, "pending_approval");
    // Pinning the current v2 succeeds.
    bot.handleWebhook(secret, message(`/approve ${pending.id} 2`));
    await until(() => sent().length >= 4);
    assert.match(sent()[3].body.text, new RegExp(`Approved ${pending.id}`));
    assert.equal(registry.getIndex(pending.id)?.status, "active");
  });
});

test("approval messages stay within Telegram's 4096-character limit with valid HTML", async () => {
  await withBot(async ({ bot, approvals, api }) => {
    const approval = makeApproval(approvals, {
      summary: "&".repeat(500),
      args: { blob: "<&>".repeat(1400) },
    });
    // notifyApproval: the HTML body must fit and balance.
    await bot.notifyApproval(approval);
    const sent = api.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 1);
    const text = sent[0].body.text as string;
    assert.ok(text.length <= 4096, `notify message is ${text.length} chars`);
    assert.match(text, /<\/pre>/);
    assertBalancedTags(text);

    // editApprovalMessage with a long denial reason.
    const denied = approvals.deny(approval.id, { actor: "telegram:42", reason: "x&".repeat(1000) })!;
    await (bot as unknown as { editApprovalMessage: (chatId: string, messageId: number, record: unknown) => Promise<void> }).editApprovalMessage(
      "42",
      55,
      denied,
    );
    const edited = api.calls.filter((c) => c.method === "editMessageText").at(-1)!;
    const editText = edited.body.text as string;
    assert.ok(editText.length <= 4096, `edit message is ${editText.length} chars`);
    assert.match(editText, /<b>Denied<\/b>/);
    assertBalancedTags(editText);
  });
});

test("/tools and /approve are gated to allowed chats", async () => {
  await withBot(async ({ bot, registry, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const pending = registry.create(toolInput("gatedtool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    // A chat outside the allow-list is silently ignored…
    const foreign = (text: string) => ({ update_id: updateId++, message: { chat: { id: 9 }, text } });
    assert.equal(bot.handleWebhook(secret, foreign("/tools")), true);
    assert.equal(bot.handleWebhook(secret, foreign(`/approve ${pending.id}`)), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent().length, 0);
    // …and the tool is still pending.
    assert.equal(registry.getIndex(pending.id)?.status, "pending_approval");
    // The allowed chat works.
    bot.handleWebhook(secret, message("/tools"));
    await until(() => sent().length === 1);
    assert.ok(sent()[0].body.text.includes(pending.id));
  });
});

let cbSeq = 0;
const callbackQuery = (data: string, chatId: number | string = 42, messageId = 55) => ({
  update_id: updateId++,
  callback_query: {
    id: `cb-${++cbSeq}`,
    from: { id: 7, is_bot: false },
    message: { message_id: messageId, chat: { id: chatId } },
    data,
  },
});

function makeApproval(approvals: ApprovalStore, overrides: Partial<ApprovalCreateInput> = {}) {
  return approvals.create({
    task_id: "t_aaaaaaaaaaaa",
    root_id: "t_aaaaaaaaaaaa",
    origin: "telegram:42",
    tool_id: "tl_calendar",
    tool_name: "calendar_create_event",
    tool_version: 3,
    summary: "Create event 'Dentist' on 2026-11-25 14:00",
    summary_source: "service",
    args: { title: "Dentist" },
    ...overrides,
  });
}

test("webhook registration subscribes to callback_query as well as message", async () => {
  const api = await fakeApi();
  const { runner, store } = stubs();
  const bot = new TelegramBot("123:abc", runner, store, new Set(["42"]), {
    apiBase: api.base,
    webhookUrl: "https://example.com/telegram/webhook",
  });
  try {
    await bot.run();
    assert.deepEqual(api.calls[0].body.allowed_updates, ["message", "callback_query"]);
  } finally {
    await bot.stop();
    api.server.close();
  }
});

test("approvals post inline buttons and a callback_query resolves them as telegram:<chatId>", async () => {
  await withBot(async ({ bot, approvals, api, secret }) => {
    const approval = makeApproval(approvals);
    await bot.notifyApproval(approval);

    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent().length, 1);
    assert.equal(String(sent()[0].body.chat_id), "42");
    assert.equal(sent()[0].body.parse_mode, "HTML");
    assert.match(sent()[0].body.text, /calendar_create_event v3/);
    assert.match(sent()[0].body.text, /Create event/);
    assert.ok(sent()[0].body.text.includes(approval.id));
    const buttons = sent()[0].body.reply_markup.inline_keyboard[0];
    assert.equal(buttons[0].text, "Approve");
    assert.equal(buttons[0].callback_data, `approve_req:${approval.id}`);
    assert.equal(buttons[1].callback_data, `deny_req:${approval.id}`);
    for (const button of buttons) assert.ok(Buffer.byteLength(button.callback_data, "utf8") <= 64);

    // Press Approve.
    const query = callbackQuery(`approve_req:${approval.id}`);
    bot.handleWebhook(secret, query);
    await until(() => approvals.get(approval.id)?.status === "approved");
    assert.equal(approvals.get(approval.id)?.resolved_by, "telegram:42");

    await until(() => api.calls.some((c) => c.method === "answerCallbackQuery"));
    const answer = api.calls.find((c) => c.method === "answerCallbackQuery")!;
    assert.equal(answer.body.callback_query_id, query.callback_query.id);
    assert.equal(answer.body.text, "Approved");

    await until(() => api.calls.some((c) => c.method === "editMessageText"));
    const edit = api.calls.find((c) => c.method === "editMessageText")!;
    assert.equal(edit.body.message_id, 55);
    assert.match(edit.body.text, /Approved/);
    assert.match(edit.body.text, /telegram:42/);
    assert.deepEqual(edit.body.reply_markup, { inline_keyboard: [] });

    // A second press on the now-settled approval reports the state without changing it.
    bot.handleWebhook(secret, callbackQuery(`approve_req:${approval.id}`));
    await until(() => api.calls.filter((c) => c.method === "answerCallbackQuery").length === 2);
    assert.match(api.calls.filter((c) => c.method === "answerCallbackQuery")[1].body.text, /already approved/i);
    assert.equal(approvals.get(approval.id)?.status, "approved");
  });
});

test("callback_query from a disallowed chat is refused and never resolves the approval", async () => {
  await withBot(async ({ bot, approvals, api, secret }) => {
    const approval = makeApproval(approvals);
    bot.handleWebhook(secret, callbackQuery(`deny_req:${approval.id}`, 9));
    await until(() => api.calls.some((c) => c.method === "answerCallbackQuery"));
    assert.equal(approvals.get(approval.id)?.status, "pending");
    assert.match(api.calls.find((c) => c.method === "answerCallbackQuery")!.body.text, /not authorised/i);

    // The allowed chat can deny.
    const query = callbackQuery(`deny_req:${approval.id}`);
    bot.handleWebhook(secret, query);
    await until(() => approvals.get(approval.id)?.status === "denied");
    assert.equal(approvals.get(approval.id)?.resolved_by, "telegram:42");
    await until(() => api.calls.filter((c) => c.method === "answerCallbackQuery").length === 2);
    assert.equal(api.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text, "Denied");

    // Unknown callback data is answered, never acted on.
    bot.handleWebhook(secret, callbackQuery("garbage"));
    await until(() => api.calls.filter((c) => c.method === "answerCallbackQuery").length === 3);
    assert.match(api.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text, /unknown action/i);
  });
});

test("/allow and /deny are text fallbacks for the approval buttons", async () => {
  await withBot(async ({ bot, approvals, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const a1 = makeApproval(approvals);
    bot.handleWebhook(secret, message(`/allow ${a1.id}`));
    await until(() => approvals.get(a1.id)?.status === "approved");
    assert.equal(approvals.get(a1.id)?.resolved_by, "telegram:42");

    const a2 = makeApproval(approvals);
    bot.handleWebhook(secret, message(`/deny ${a2.id} not this time`));
    await until(() => approvals.get(a2.id)?.status === "denied");
    assert.equal(approvals.get(a2.id)?.reason, "not this time");
    assert.equal(approvals.get(a2.id)?.resolved_by, "telegram:42");

    bot.handleWebhook(secret, message("/allow"));
    await until(() => sent().some((c) => /Usage: \/allow/.test(c.body.text)));
    bot.handleWebhook(secret, message("/deny"));
    await until(() => sent().some((c) => /Usage: \/deny/.test(c.body.text)));
    bot.handleWebhook(secret, message("/allow deadbeefdead"));
    await until(() => sent().some((c) => /No approval deadbeefdead/.test(c.body.text)));
  });
});

test("web-origin approvals broadcast to allowed chats and mark agent summaries unverified", async () => {
  await withBot(async ({ bot, approvals, api }) => {
    const approval = makeApproval(approvals, {
      origin: "web",
      summary: "Open a PR with a small docs fix",
      summary_source: "agent",
    });
    await bot.notifyApproval(approval);
    const sent = api.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0].body.chat_id), "42");
    assert.match(sent[0].body.text, /not verified by isidore/);
  });
});

const TG_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const TG_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function visionCaps(modalities: Record<string, string[]> | "fail"): ModelCapabilities {
  return new ModelCapabilities({
    retryCooldownMs: 0,
    fetchFn: (async () => {
      if (modalities === "fail") return new Response("down", { status: 503 });
      return new Response(
        JSON.stringify({
          data: Object.entries(modalities).map(([id, m]) => ({ id, architecture: { input_modalities: m } })),
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
}

async function withPhotoBot(
  files: Record<string, Buffer>,
  caps: ModelCapabilities,
  defaultModel: string,
  run: (ctx: {
    bot: TelegramBot;
    store: TaskStore;
    uploadsRoot: string;
    api: Awaited<ReturnType<typeof fakeApi>>;
    secret: string;
  }) => Promise<void>,
  extraOptions: Partial<TelegramOptions> = {},
): Promise<void> {
  const api = await fakeApi(files);
  const dir = mkdtempSync(join(tmpdir(), "isidore-tg-photo-"));
  const store = new TaskStore(join(dir, "tasks"), 10_000);
  const uploadsRoot = join(dir, "uploads");
  const runner = {
    create: (prompt: string, overrides: Partial<Task> = {}) => {
      const task = createTask(prompt, overrides);
      store.add(task);
      return task;
    },
    cancel: () => false,
  };
  const bot = new TelegramBot("123:secret-token", runner as any, store, new Set(["42"]), {
    apiBase: api.base,
    webhookUrl: "https://example.com/telegram/webhook",
    uploadsRoot,
    capabilities: caps,
    defaultModel,
    albumDebounceMs: 40,
    ...extraOptions,
  });
  try {
    await run({ bot, store, uploadsRoot, api, secret: deriveWebhookSecret("123:secret-token") });
  } finally {
    await bot.stop();
    api.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Telegram handles photo, image document, and photo reply follow-ups", async () => {
  const files: Record<string, Buffer> = {
    "photos/small.bin": TG_PNG,
    "photos/large.bin": TG_JPEG,
    "photos/doc1.bin": TG_PNG,
  };
  const caps = visionCaps({ "vision/m": ["text", "image"] });
  await caps.refresh();

  await withPhotoBot(files, caps, "openrouter/vision/m", async ({ bot, store, uploadsRoot, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");

    // 1. Photo selects largest PhotoSize under MAX_UPLOAD_BYTES and uses caption as prompt.
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: {
        chat: { id: 42 },
        caption: "what is this?",
        photo: [
          { file_id: "small", width: 100, height: 100, file_size: 100 },
          { file_id: "large", width: 800, height: 600, file_size: 200 },
          { file_id: "huge", width: 4000, height: 4000, file_size: MAX_UPLOAD_BYTES + 10 },
        ],
      },
    });
    await until(() => store.list(10).length === 1);
    const task1 = store.list(10)[0];
    assert.equal(task1.prompt, "what is this?");
    assert.equal(task1.uploads.length, 1);
    assert.equal(task1.uploads[0].content_type, "image/jpeg");
    assert.deepEqual(readFileSync(uploadPath(uploadsRoot, task1.id, task1.uploads[0].id)), TG_JPEG);
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /1 image/);

    // 2. Photo-reply to bot task message continues the conversation.
    finish(store, task1, "it is a jpeg");
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: {
        chat: { id: 42 },
        caption: "now check this document",
        document: { file_id: "doc1", file_name: "scan.png", mime_type: "image/png", file_size: TG_PNG.byteLength },
        reply_to_message: { from: { id: 123, is_bot: true }, text: `${task1.id}  succeeded\nit is a jpeg` },
      },
    });
    await until(() => store.list(10).length === 2);
    const follow = store.list(10).find((t) => t.prompt === "now check this document")!;
    assert.equal(follow.thread_id, task1.id);
    assert.equal(follow.parent_id, task1.id);
    assert.equal(follow.uploads.length, 1);
    assert.equal(follow.uploads[0].name, "scan.png");
    assert.ok(existsSync(uploadPath(uploadsRoot, task1.id, follow.uploads[0].id)));
    await until(() => sent().length === 2);
    assert.match(sent()[1].body.text, /follow-up of/);

    // 3. Photo without reply_to_message also continues the current conversation.
    finish(store, follow, "looks good");
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: {
        chat: { id: 42 },
        caption: "another angle",
        photo: [{ file_id: "small", width: 100, height: 100, file_size: 100 }],
      },
    });
    await until(() => store.list(10).length === 3);
    const follow2 = store.list(10).find((t) => t.prompt === "another angle")!;
    assert.equal(follow2.thread_id, task1.id);
    assert.equal(follow2.parent_id, follow.id);

    // 4. Photo with /new caption starts a new conversation even while follow2 is queued.
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: {
        chat: { id: 42 },
        caption: "/new fresh photo",
        photo: [{ file_id: "small", width: 100, height: 100, file_size: 100 }],
      },
    });
    await until(() => store.list(10).length === 4);
    const freshPhoto = store.list(10).find((t) => t.prompt === "fresh photo")!;
    assert.equal(freshPhoto.thread_id, null);
    assert.equal(freshPhoto.parent_id, null);
  });
});

test("Telegram debounces media_group_id albums into one turn (max 4 images)", async () => {
  const files: Record<string, Buffer> = {
    "photos/a1.bin": TG_PNG,
    "photos/a2.bin": TG_JPEG,
    "photos/a3.bin": TG_PNG,
  };
  const caps = visionCaps({ "vision/m": ["text", "image"] });
  await caps.refresh();

  await withPhotoBot(files, caps, "openrouter/vision/m", async ({ bot, store, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");

    for (const [idx, fid] of ["a1", "a2", "a3"].entries()) {
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          media_group_id: "grp-1",
          ...(idx === 0 ? { caption: "compare these three" } : {}),
          photo: [{ file_id: fid, width: 400, height: 400, file_size: 100 }],
        },
      });
    }
    await until(() => store.list(10).length === 1);
    const task = store.list(10)[0];
    assert.equal(task.prompt, "compare these three");
    assert.equal(task.uploads.length, 3);
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /3 images/);
  });
});

test("Telegram photo handling gates on vision capability, rejects disguised SVG, and never leaks token URLs", async () => {
  const files: Record<string, Buffer> = {
    "photos/svg.bin": Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    "photos/missing.bin": TG_PNG,
  };
  const textCaps = visionCaps({ "text/m": ["text"] });
  await textCaps.refresh();

  // Text-only model rejects photos with a helpful error.
  await withPhotoBot(files, textCaps, "openrouter/text/m", async ({ bot, store, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: { chat: { id: 42 }, photo: [{ file_id: "svg", width: 100, height: 100 }] },
    });
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /does not support images/);
    assert.equal(store.list(10).length, 0);
  });

  // Disguised SVG & missing file download fail cleanly without leaking bot token.
  const okCaps = visionCaps({ "vision/m": ["text", "image"] });
  await okCaps.refresh();
  await withPhotoBot(files, okCaps, "openrouter/vision/m", async ({ bot, store, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: {
        chat: { id: 42 },
        document: { file_id: "svg", file_name: "fake.png", mime_type: "image/png" },
      },
    });
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /unsupported image format/i);
    assert.ok(!sent()[0].body.text.includes("secret-token"));

    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: { chat: { id: 42 }, photo: [{ file_id: "nope", width: 100, height: 100 }] },
    });
    await until(() => sent().length === 2);
    assert.match(sent()[1].body.text, /Failed to download image/);
    assert.ok(!sent()[1].body.text.includes("secret-token"));
    assert.equal(store.list(10).length, 0);
  });

  // Unavailable capabilities fail closed.
  const failedCaps = visionCaps("fail");
  await withPhotoBot(files, failedCaps, "openrouter/vision/m", async ({ bot, store, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    bot.handleWebhook(secret, {
      update_id: updateId++,
      message: { chat: { id: 42 }, photo: [{ file_id: "missing", width: 100, height: 100 }] },
    });
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /capabilities unavailable/);
    assert.equal(store.list(10).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Part 5: grouped /tools lines + /approve <col-id> [revision]
// ---------------------------------------------------------------------------

test("/tools groups a pending collection's members under one line", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const { collection, toolIds } = seedPendingCollection(registry, collections, "webcal", [
      "list_events",
      "search_events",
      "create_event",
    ]);
    // An ungrouped pending tool still renders exactly as before.
    const loose = registry.create(toolInput("loosetool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    registry.requestPromotion(loose.id, "loose reason");

    bot.handleWebhook(secret, message("/tools"));
    await until(() => sent().length === 1);
    const listing = sent()[0].body.text;
    assert.match(listing, /Pending approval/);
    // ONE collection line with the whole group summary.
    assert.match(
      listing,
      new RegExp(`${collection.id}\\s+webcal\\s+rev 1 \\(3 tools: list_events, search_events, create_event\\)`),
    );
    assert.match(listing, /useful for every conversation/);
    // Member tools are NOT listed individually (their ids never appear).
    for (const toolId of toolIds) assert.ok(!listing.includes(toolId), `${toolId} should be grouped`);
    // The ungrouped pending tool is still a normal line.
    assert.ok(listing.includes(loose.id));
    assert.ok(listing.includes("loosetool"));
    assert.match(listing, /loose reason/);
    // The hint keeps /approve <id> and mentions the collection form.
    assert.match(listing, /\/approve &lt;id&gt;/);
    assert.match(listing, /\/approve &lt;col-id&gt;/);
  });
});

test("/tools groups an active global collection's members under one line", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const toolIds = ["list_events", "create_event"].map(
      (name) => registry.create(toolInput(name), { scope: "global", rootId: null, taskId: null, origin: "human" }).id,
    );
    const collection = collections.create(
      { name: "webcal", description: "active collection" },
      { scope: "global", rootId: null, taskId: null, origin: "human" },
      { toolIds },
    );
    for (const toolId of toolIds) registry.setCollection(toolId, collection.id);

    bot.handleWebhook(secret, message("/tools"));
    await until(() => sent().length === 1);
    const listing = sent()[0].body.text;
    assert.match(listing, /Active global tools/);
    assert.match(listing, new RegExp(`${collection.id}\\s+webcal\\s+rev 1 \\(2 tools: list_events, create_event\\)`));
    for (const toolId of toolIds) assert.ok(!listing.includes(toolId), `${toolId} should be grouped`);
  });
});

test("/approve <col_id> promotes the collection and ALL members to active+global+unowned", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const { collection, toolIds } = seedPendingCollection(registry, collections, "webcal", [
      "list_events",
      "search_events",
      "create_event",
    ]);

    bot.handleWebhook(secret, message(`/approve ${collection.id}`));
    await until(() => sent().length >= 2);
    // Name + revision echoed BEFORE applying, then the promoted member list.
    assert.match(sent()[0].body.text, new RegExp(`Approving collection webcal rev 1 \\(${collection.id}, 3 tools\\)`));
    assert.match(sent()[1].body.text, /Approved collection webcal/);
    for (const name of ["list_events", "search_events", "create_event"]) assert.ok(sent()[1].body.text.includes(name));

    const approved = collections.get(collection.id)!;
    assert.equal(approved.status, "active");
    assert.equal(approved.scope, "global");
    assert.equal(approved.owner_root_id, null);
    assert.equal(approved.owner_task_id, null);
    for (const toolId of toolIds) {
      const index = registry.getIndex(toolId)!;
      assert.equal(index.status, "active");
      assert.equal(index.scope, "global");
      assert.equal(index.owner_root_id, null);
      assert.equal(index.owner_task_id, null);
    }
  });
});

test("/approve <col_id> <stale revision> is refused and leaves the collection pending", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const { collection, toolIds } = seedPendingCollection(registry, collections, "webcal", ["list_events", "create_event"]);
    // A later member add/revision bump: a review of rev 1 is now stale.
    collections.bumpRevision(collection.id);
    assert.equal(collections.get(collection.id)?.revision, 2);

    bot.handleWebhook(secret, message(`/approve ${collection.id} 1`));
    await until(() => sent().length >= 2);
    assert.match(sent()[0].body.text, new RegExp(`Approving collection webcal rev 2 \\(${collection.id}, 2 tools\\)`));
    assert.match(sent()[1].body.text, /Not approved:.*reviewed revision 1/);
    assert.equal(collections.get(collection.id)?.status, "pending_approval");
    for (const toolId of toolIds) assert.equal(registry.getIndex(toolId)?.status, "pending_approval");
  });
});

test("/approve pins the reviewed collection revision: a member update during the announcement is refused", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const { collection, toolIds } = seedPendingCollection(registry, collections, "webcal", ["list_events", "create_event"]);

    // Interpose on the announcement send: simulate an agent tool_update landing
    // in the TOCTOU window before approveCollectionPromotion runs.
    const realPost = (bot as unknown as { post: (...args: unknown[]) => Promise<boolean> }).post.bind(bot);
    let bumped = false;
    (bot as unknown as { post: (...args: unknown[]) => Promise<boolean> }).post = async (...args: unknown[]) => {
      const result = await realPost(...args);
      if (!bumped && String(args[1] ?? "").includes("Approving collection")) {
        bumped = true;
        registry.update(toolIds[0], toolInput("list_events"));
        collections.bumpRevision(collection.id);
      }
      return result;
    };

    bot.handleWebhook(secret, message(`/approve ${collection.id}`));
    await until(() => sent().length >= 2);
    assert.match(sent()[1].body.text, /Not approved:.*reviewed revision 1/);
    // The unreviewed revision must NOT have been activated.
    assert.equal(collections.get(collection.id)?.status, "pending_approval");
    assert.equal(collections.get(collection.id)?.revision, 2);
    for (const toolId of toolIds) assert.equal(registry.getIndex(toolId)?.status, "pending_approval");
  });
});

test("/approve <col_id> rejects a non-positive revision argument", async () => {
  await withCollectionBot(async ({ bot, registry, collections, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const { collection } = seedPendingCollection(registry, collections, "webcal", ["list_events"]);
    bot.handleWebhook(secret, message(`/approve ${collection.id} 0`));
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /Revision must be a positive integer/);
    assert.equal(collections.get(collection.id)?.status, "pending_approval");
  });
});

test("/approve col_… without a collection registry reports it is not configured", async () => {
  await withBot(async ({ bot, registry, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    // The tool registry IS configured, so the error is specifically about the
    // missing collection registry.
    registry.create(toolInput("pendingtool"), { scope: "global", rootId: "t_a", taskId: "t_a", origin: "task" });
    bot.handleWebhook(secret, message("/approve col_abcdef012345"));
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /Collection registry is not configured\./);
  });
});

// ---------------------------------------------------------------------------
// Wave 3 Worker E: Telegram categories
// ---------------------------------------------------------------------------

function testCategories(): CategoriesConfig {
  return {
    version: 1,
    default_category: "question",
    classifier: {
      model: "openrouter/test/text",
      timeout_ms: 1000,
      max_context_chars: 2000,
      reclassify: "every-turn",
      n_turns: 3,
      switch_threshold: 0.7,
    },
    categories: [
      {
        id: "question",
        description: "Quick questions and explanations.",
        model: "openrouter/test/text",
        thinking_level: "low",
        prompt_append: "",
        tools: { allow: "*" },
      },
      {
        id: "code",
        description: "Coding and implementation tasks.",
        model: "openrouter/test/vision",
        thinking_level: "medium",
        prompt_append: "",
        tools: { allow: "*" },
      },
    ],
  };
}

test("/category lists, sets, validates, clears, and is disabled without config", async () => {
  const categories = testCategories();
  await withBot(
    async ({ bot, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      const chatCategories = (bot as unknown as { chatCategories: Map<string, string | null> }).chatCategories;

      bot.handleWebhook(secret, message("/help"));
      await until(() => sent().length === 1);
      assert.match(sent()[0].body.text, /\/category/);

      // Bare /category shows auto plus every configured id + description.
      bot.handleWebhook(secret, message("/category"));
      await until(() => sent().length === 2);
      const listing = sent()[1].body.text;
      assert.match(listing, /Current category: auto/);
      assert.match(listing, /question\s+Quick questions and explanations\./);
      assert.match(listing, /code\s+Coding and implementation tasks\./);

      // /category <id> stores the sticky override.
      bot.handleWebhook(secret, message("/category code"));
      await until(() => sent().length === 3);
      assert.match(sent()[2].body.text, /Category set to code/);
      assert.equal(chatCategories.get("42"), "code");

      // Bare /category now reports the active selection.
      bot.handleWebhook(secret, message("/category"));
      await until(() => sent().length === 4);
      assert.match(sent()[3].body.text, /Current category: code/);

      // Invalid id reports the allowed ids and leaves state untouched.
      bot.handleWebhook(secret, message("/category nope"));
      await until(() => sent().length === 5);
      assert.match(sent()[4].body.text, /Unknown category/);
      assert.match(sent()[4].body.text, /Allowed category IDs: question, code\./);
      assert.equal(chatCategories.get("42"), "code");

      // auto clears; clear/off are aliases.
      bot.handleWebhook(secret, message("/category auto"));
      await until(() => sent().length === 6);
      assert.match(sent()[5].body.text, /override cleared/i);
      assert.equal(chatCategories.get("42"), null);
      bot.handleWebhook(secret, message("/category code"));
      await until(() => sent().length === 7);
      assert.equal(chatCategories.get("42"), "code");
      bot.handleWebhook(secret, message("/category clear"));
      await until(() => sent().length === 8);
      assert.equal(chatCategories.get("42"), null);
      bot.handleWebhook(secret, message("/category code"));
      await until(() => sent().length === 9);
      bot.handleWebhook(secret, message("/category off"));
      await until(() => sent().length === 10);
      assert.equal(chatCategories.get("42"), null);
    },
    { categories },
  );

  await withBot(async ({ bot, api, secret }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const chatCategories = (bot as unknown as { chatCategories: Map<string, string | null> }).chatCategories;

    bot.handleWebhook(secret, message("/help"));
    await until(() => sent().length === 1);
    assert.doesNotMatch(sent()[0].body.text, /\/category/);

    bot.handleWebhook(secret, message("/category"));
    await until(() => sent().length === 2);
    assert.match(sent()[1].body.text, /Categories are not enabled/);
    assert.match(sent()[1].body.text, /Allowed category IDs: \(none\)/);

    bot.handleWebhook(secret, message("/category code"));
    await until(() => sent().length === 3);
    assert.match(sent()[2].body.text, /Categories are not enabled/);
    assert.equal(chatCategories.size, 0);
  });
});

test("sticky chat category propagates to new, follow-up and /new turns; auto resets to classifier", async () => {
  const categories = testCategories();
  await withBot(
    async ({ bot, store, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");

      bot.handleWebhook(secret, message("/category code"));
      await until(() => sent().some((c) => /Category set to code/.test(c.body.text)));

      // New conversation turn.
      bot.handleWebhook(secret, message("write a helper"));
      await until(() => store.list(10).length === 1);
      const first = store.list(10).find((t) => t.prompt === "write a helper")!;
      assert.equal(first.category, "code");
      assert.equal(first.category_source, "user");
      finish(store, first);

      // Follow-up turn inherits the sticky override.
      bot.handleWebhook(secret, message("now test it"));
      await until(() => store.list(10).length === 2);
      const follow = store.list(10).find((t) => t.prompt === "now test it")!;
      assert.equal(follow.thread_id, first.id);
      assert.equal(follow.category, "code");
      assert.equal(follow.category_source, "user");
      finish(store, follow);

      // /new <prompt> uses the override too.
      bot.handleWebhook(secret, message("/new fresh start"));
      await until(() => store.list(10).length === 3);
      const fresh = store.list(10).find((t) => t.prompt === "fresh start")!;
      assert.equal(fresh.thread_id, null);
      assert.equal(fresh.category, "code");
      assert.equal(fresh.category_source, "user");
      finish(store, fresh);

      // /category auto leaves new tasks null so the runner classifies them.
      bot.handleWebhook(secret, message("/category auto"));
      await until(() => sent().some((c) => /override cleared/i.test(c.body.text)));
      bot.handleWebhook(secret, message("/new auto turn"));
      await until(() => store.list(10).length === 4);
      const auto = store.list(10).find((t) => t.prompt === "auto turn")!;
      assert.equal(auto.category, null);
      assert.equal(auto.category_source, null);
    },
    { categories },
  );
});

test("/category resolves real IDs before auto/clear/off aliases", async () => {
  const categories = testCategories();
  for (const id of ["auto", "clear", "off"]) {
    categories.categories.push({
      id,
      description: `Category named ${id}.`,
      model: "openrouter/test/text",
      thinking_level: "low",
      prompt_append: "",
      tools: { allow: "*" },
    });
  }
  await withBot(
    async ({ bot, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      const chatCategories = (bot as unknown as { chatCategories: Map<string, string | null> }).chatCategories;
      for (const [index, id] of ["auto", "clear", "off"].entries()) {
        bot.handleWebhook(secret, message(`/category ${id}`));
        await until(() => sent().length === index + 1);
        assert.match(sent()[index].body.text, new RegExp(`Category set to ${id}`));
        assert.equal(chatCategories.get("42"), id);
      }
    },
    { categories },
  );
});

test("sticky chat category is isolated per chat", async () => {
  const categories = testCategories();
  await withBot(
    async ({ bot, store, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      const chatMessage = (chatId: number, text: string) => ({
        update_id: updateId++,
        message: { chat: { id: chatId }, text },
      });
      const chatCategories = (bot as unknown as { chatCategories: Map<string, string | null> }).chatCategories;

      bot.handleWebhook(secret, chatMessage(42, "/category code"));
      await until(() => sent().some((c) => /Category set to code/.test(c.body.text)));
      bot.handleWebhook(secret, chatMessage(43, "/category question"));
      await until(() => sent().some((c) => /Category set to question/.test(c.body.text)));

      bot.handleWebhook(secret, chatMessage(42, "forty two prompt"));
      await until(() => store.list(10).some((t) => t.prompt === "forty two prompt"));
      bot.handleWebhook(secret, chatMessage(43, "forty three prompt"));
      await until(() => store.list(10).some((t) => t.prompt === "forty three prompt"));

      const task42 = store.list(10).find((t) => t.prompt === "forty two prompt")!;
      const task43 = store.list(10).find((t) => t.prompt === "forty three prompt")!;
      assert.equal(task42.origin, "telegram:42");
      assert.equal(task42.category, "code");
      assert.equal(task42.category_source, "user");
      assert.equal(task43.origin, "telegram:43");
      assert.equal(task43.category, "question");
      assert.equal(task43.category_source, "user");

      // Clearing one chat's override leaves the other chat untouched.
      bot.handleWebhook(secret, chatMessage(42, "/category auto"));
      await until(() => sent().some((c) => /override cleared/i.test(c.body.text)));
      assert.equal(chatCategories.get("42"), null);
      assert.equal(chatCategories.get("43"), "question");
    },
    { categories },
    new Set(["42", "43"]),
  );
});

test("task headers include the category ID and source when a category is set", async () => {
  await withBot(async ({ bot, store, api }) => {
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    const classified = finish(
      store,
      createTask("q", { origin: "telegram:42", category: "question", category_source: "classifier" }),
    );
    await bot.notify(classified);
    await until(() => sent().length === 1);
    assert.match(sent()[0].body.text, /\[question \(classifier\)\]/);

    // The source is HTML-escaped in the rendered Telegram message.
    const weird = finish(
      store,
      createTask("w", {
        origin: "telegram:42",
        category: "question",
        category_source: "<user&>" as unknown as Task["category_source"],
      }),
    );
    await bot.notify(weird);
    await until(() => sent().length === 2);
    assert.match(sent()[1].body.text, /\[question \(&lt;user&amp;&gt;\)\]/);
    assert.ok(!sent()[1].body.text.includes("<user&>"));

    // With no category source only the category ID is shown.
    const noSource = finish(
      store,
      createTask("n", { origin: "telegram:42", category: "code", category_source: null }),
    );
    await bot.notify(noSource);
    await until(() => sent().length === 3);
    assert.match(sent()[2].body.text, /\[code\]/);
    assert.ok(!sent()[2].body.text.includes("[code ("));
  });
});

const categoryVisionCaps = () =>
  visionCaps({ "test/text": ["text"], "test/vision": ["text", "image"] });

test("photo turns apply the sticky category and gate vision on the category model", async () => {
  const files: Record<string, Buffer> = { "photos/img.bin": TG_PNG };
  const categories = testCategories();
  const caps = categoryVisionCaps();
  await caps.refresh();

  // Default model is text-only, but the selected category uses a vision model:
  // the override both propagates onto the task and enables the image turn.
  await withPhotoBot(
    files,
    caps,
    "openrouter/test/text",
    async ({ bot, store, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      bot.handleWebhook(secret, message("/category code"));
      await until(() => sent().some((c) => /Category set to code/.test(c.body.text)));

      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          caption: "what is this?",
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
        },
      });
      await until(() => store.list(10).length === 1);
      const first = store.list(10)[0];
      assert.equal(first.category, "code");
      assert.equal(first.category_source, "user");
      assert.equal(first.uploads.length, 1);
      finish(store, first);

      // Follow-up image turn keeps the sticky category too.
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          caption: "and this one?",
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
        },
      });
      await until(() => store.list(10).length === 2);
      const follow = store.list(10).find((t) => t.prompt === "and this one?")!;
      assert.equal(follow.thread_id, first.id);
      assert.equal(follow.category, "code");
      assert.equal(follow.category_source, "user");
    },
    { categories },
  );

  // Default model is vision-capable, but the selected category uses a text-only
  // model: the image turn must be rejected.
  await withPhotoBot(
    files,
    caps,
    "openrouter/test/vision",
    async ({ bot, store, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      bot.handleWebhook(secret, message("/category question"));
      await until(() => sent().some((c) => /Category set to question/.test(c.body.text)));
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
        },
      });
      await until(() => sent().some((c) => /does not support images/.test(c.body.text)));
      assert.equal(store.list(10).length, 0);
    },
    { categories },
  );
});

test("photo turns work with categories disabled", async () => {
  const files: Record<string, Buffer> = { "photos/img.bin": TG_PNG };
  const caps = categoryVisionCaps();
  await caps.refresh();

  await withPhotoBot(
    files,
    caps,
    "openrouter/test/vision",
    async ({ bot, store, secret }) => {
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          caption: "no categories here",
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
        },
      });
      await until(() => store.list(10).length === 1);
      const task = store.list(10)[0];
      assert.equal(task.category, null);
      assert.equal(task.category_source, null);
      assert.equal(task.uploads.length, 1);
    },
  );
});

test("photo turns gate vision on the parent task's category model when no chat override is set", async () => {
  const files: Record<string, Buffer> = { "photos/img.bin": TG_PNG };
  const categories = testCategories();
  const caps = categoryVisionCaps();
  await caps.refresh();

  await withPhotoBot(
    files,
    caps,
    "openrouter/test/text",
    async ({ bot, store, api, secret }) => {
      const sent = () => api.calls.filter((c) => c.method === "sendMessage");
      const parent = finish(
        store,
        createTask("vision parent", { origin: "telegram:42", category: "code", category_source: "classifier" }),
      );
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          caption: "follow up with image",
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
        },
      });
      await until(() => store.list(10).length === 2);
      const child = store.list(10).find((t) => t.prompt === "follow up with image")!;
      assert.equal(child.thread_id, parent.id);
      assert.equal(child.uploads.length, 1);

      // A parent with a text-only category model rejects the image turn.
      bot.handleWebhook(secret, message("/new"));
      await until(() => sent().some((c) => /Started a new conversation/.test(c.body.text)));
      const isolated = finish(
        store,
        createTask("isolated text parent", {
          origin: "telegram:42",
          category: "question",
          category_source: "classifier",
        }),
      );
      assert.equal(isolated.category, "question");
      const before = store.list(10).length;
      bot.handleWebhook(secret, {
        update_id: updateId++,
        message: {
          chat: { id: 42 },
          caption: "text parent image",
          photo: [{ file_id: "img", width: 100, height: 100, file_size: 100 }],
          reply_to_message: { from: { id: 123, is_bot: true }, text: `${isolated.id}  succeeded\nok` },
        },
      });
      await until(() => sent().some((c) => /does not support images/.test(c.body.text)));
      assert.equal(store.list(10).length, before);
    },
    { categories },
  );
});


test("browser_handoff approvals render the handoff card and resolve via callbacks", async () => {
  await withBot(async ({ bot, approvals, api, secret }) => {
    const approval = makeApproval(approvals, {
      origin: "telegram:42",
      tool_name: "browser_handoff",
      tool_version: null,
      summary: "Complete 2FA <now>",
      summary_source: "agent",
      kind: "browser_handoff",
      handoff: {
        task_id: "t_aaaaaaaaaaaa",
        mode: "handoff",
        live_view_path: "/api/tasks/t_aaaaaaaaaaaa/browser/viewer",
        instructions: "Enter code <&>",
      },
      args: {
        reason: "Complete 2FA <now>",
        instructions: "Enter code <&>",
        live_view_path: "/api/tasks/t_aaaaaaaaaaaa/browser/viewer",
      },
    });
    await bot.notifyApproval(approval);
    const sent = () => api.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent().length, 1);
    const text = sent()[0].body.text as string;
    assert.match(text, /<b>Browser handoff required<\/b>/);
    assert.match(text, /not verified by isidore/);
    assert.match(text, /Complete 2FA &lt;now&gt;/);
    assert.match(text, /Enter code &lt;&amp;&gt;/);
    assert.doesNotMatch(text, /<now>/);
    assertBalancedTags(text);
    const buttons = sent()[0].body.reply_markup.inline_keyboard[0];
    assert.equal(buttons[0].text, "Done — return control");
    assert.equal(buttons[0].callback_data, `approve_req:${approval.id}`);
    assert.equal(buttons[1].text, "Cancel handoff");
    assert.equal(buttons[1].callback_data, `deny_req:${approval.id}`);

    const query = callbackQuery(`approve_req:${approval.id}`);
    bot.handleWebhook(secret, query);
    await until(() => approvals.get(approval.id)?.status === "approved");
    assert.equal(approvals.get(approval.id)?.resolved_by, "telegram:42");
    await until(() => api.calls.some((c) => c.method === "editMessageText"));
    const edited = api.calls.filter((c) => c.method === "editMessageText").at(-1)!;
    assert.match(edited.body.text, /Browser handoff required/);
    assert.match(edited.body.text, /<b>Approved<\/b>/);
    assertBalancedTags(edited.body.text);

    const second = makeApproval(approvals, {
      origin: "telegram:42",
      tool_name: "browser_handoff",
      tool_version: null,
      summary: "Second handoff",
      summary_source: "agent",
      kind: "browser_handoff",
      args: { reason: "Second handoff" },
    });
    await bot.notifyApproval(second);
    const denyQuery = callbackQuery(`deny_req:${second.id}`);
    bot.handleWebhook(secret, denyQuery);
    await until(() => approvals.get(second.id)?.status === "denied");
    await until(() =>
      api.calls.some(
        (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === denyQuery.callback_query.id,
      ),
    );
    const answer = api.calls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === denyQuery.callback_query.id,
    )!;
    assert.equal(answer.body.text, "Denied");
  });
});
