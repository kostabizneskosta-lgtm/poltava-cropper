/**
 * poltava-svitlo-bot — Cloudflare Worker (Telegram-бот графіків відключень, Полтава)
 *
 * Bindings / vars:
 *   DB              — D1: subscribers(chat_id, queue), schedule_cache(post_id, image_hash, image_url,
 *                     file_ids_json, broadcast_done, broadcast_offset, ...), state(key, value).
 *                     Таблиці й відсутні колонки створюються автоматично.
 *   BOT_TOKEN       — secret
 *   CHANNEL         — username каналу без @ (https://t.me/s/<CHANNEL>)
 *   CROPPER_URL     — https://poltava-cropper.onrender.com (без / в кінці)
 *   WEBHOOK_SECRET  — secret (захищає /webhook, /setup, /check, /diag, /preview)
 *   ADMIN_CHAT_ID   — (необов'язково) chat_id адміна: /debug, /diag, /reload all
 *   ADMIN_LOG       — (необов'язково) "1" = надсилати адміну помилки (не частіше 1 разу на хв)
 *   KEYWORDS        — (необов'язково) через кому; пост з фото = графік, якщо текст містить слово
 *   BATCH_SIZE      — (необов'язково) підписників за один запуск cron, деф. 25
 *   CROP_VERSION    — (необов'язково) перекриває константу нижче
 *
 * Cron: кожні 2 хвилини (wrangler.toml: crons = ["*\/2 * * * *"])
 *
 * Важливо: після відповіді на webhook Cloudflare дає ctx.waitUntil лише ~30 с.
 * Якщо Render ще прокидається, запит користувача ставиться в чергу (state: pending:<chat_id>)
 * і його доставляє cron (там ліміт 15 хв). Cron також пінгує Render, щоб він не засинав.
 */

const CROP_VERSION = "2026-12-21.3";

const QUEUES = [
  "1.1", "1.2", "2.1", "2.2", "3.1", "3.2",
  "4.1", "4.2", "5.1", "5.2", "6.1", "6.2",
];

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const WEBHOOK_BUDGET_MS = 22000;
const PENDING_MAX_AGE_MS = 30 * 60 * 1000;
const PENDING_MAX_ATTEMPTS = 6;

const BTN_NOW = "📊 Мій графік";
const BTN_RELOAD = "🔄 Оновити";
const BTN_QUEUE = "🔢 Змінити чергу";

const HELP_TEXT = [
  "Я надсилаю графік відключень світла лише для вашої черги.",
  "",
  "/queue — обрати або змінити чергу (можна одразу: /queue 3.2)",
  "/now — поточний графік моєї черги",
  "/reload — перечитати канал і надіслати свіжий графік",
  "/status — моя підписка",
  "/stop — відписатися",
].join("\n");

let schemaReady = false;

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/" || path === "/health") {
        return json({ ok: true, version: cropVersion(env) });
      }

      if (path === "/webhook" && request.method === "POST") {
        if (env.WEBHOOK_SECRET) {
          const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
          if (got !== env.WEBHOOK_SECRET) {
            slog("WEBHOOK", "bad secret token");
            return new Response("forbidden", { status: 403 });
          }
        }
        const update = await request.json().catch(() => null);
        if (update) {
          const deadline = Date.now() + WEBHOOK_BUDGET_MS;
          ctx.waitUntil(
            handleUpdate(env, update, deadline).catch((e) => reportError(env, "UPDATE", e))
          );
        }
        return new Response("ok");
      }

      if (path === "/setup") {
        if (!checkKey(env, url)) return new Response("forbidden", { status: 403 });
        return json(await setupWebhook(env, url.origin));
      }

      if (path === "/check") {
        if (!checkKey(env, url)) return new Response("forbidden", { status: 403 });
        return json(await runCron(env, { force: url.searchParams.get("force") === "1" }));
      }

      if (path === "/diag") {
        if (!checkKey(env, url)) return new Response("forbidden", { status: 403 });
        return json(await diagnostics(env));
      }

      if (path === "/preview") {
        if (!checkKey(env, url)) return new Response("forbidden", { status: 403 });
        await ensureSchema(env);
        const queue = normalizeQueue(url.searchParams.get("queue") || "3.2");
        const sched = await getLatestSchedule(env);
        if (!sched || !queue) return json({ ok: false, error: "no schedule or bad queue" }, 404);
        const debug = url.searchParams.get("debug") === "1";
        return Response.redirect(cropUrl(env, sched.image_url, queue, debug), 302);
      }

      return new Response("not found", { status: 404 });
    } catch (e) {
      await reportError(env, "FETCH", e);
      return json({ ok: false, error: errText(e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, {}).catch((e) => reportError(env, "CRON", e)));
  },
};

// ---------------------------------------------------------------------------
// Utils / logging
// ---------------------------------------------------------------------------

function slog(tag, ...parts) {
  console.log(`[SVITLO:${tag}]`, ...parts);
}

function errText(e) {
  return String((e && (e.stack || e.message)) || e);
}

async function reportError(env, where, e) {
  slog("ERROR", where, errText(e));
  await notifyAdmin(env, `${where}: ${String((e && e.message) || e)}`);
}

async function notifyAdmin(env, text) {
  if (!env.ADMIN_CHAT_ID || String(env.ADMIN_LOG || "") !== "1") return;
  try {
    await ensureSchema(env);
    const last = Number(await getState(env, "admin_log_ts")) || 0;
    if (Date.now() - last < 60000) return;
    await setState(env, "admin_log_ts", String(Date.now()));
    await tg(env, "sendMessage", {
      chat_id: env.ADMIN_CHAT_ID,
      text: `⚠️ svitlo-bot\n${String(text).slice(0, 3500)}`,
      disable_web_page_preview: true,
    });
  } catch (e) {
    console.log("[SVITLO:ERROR] notifyAdmin", errText(e));
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function checkKey(env, url) {
  return !!env.WEBHOOK_SECRET && url.searchParams.get("key") === env.WEBHOOK_SECRET;
}

function cropVersion(env) {
  return (env.CROP_VERSION && String(env.CROP_VERSION).trim()) || CROP_VERSION;
}

function cropperBase(env) {
  return String(env.CROPPER_URL || "").trim().replace(/\/+$/, "");
}

function cropUrl(env, imageUrl, queue, debug = false) {
  const p = new URLSearchParams({ url: imageUrl, queue, v: cropVersion(env) });
  if (debug) p.set("debug", "1");
  return `${cropperBase(env)}/crop?${p.toString()}`;
}

function normalizeQueue(raw) {
  if (!raw) return null;
  let q = String(raw).trim().replace(",", ".").replace(/\s+/g, "");
  if (/^\d\d$/.test(q)) q = `${q[0]}.${q[1]}`;
  return QUEUES.includes(q) ? q : null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function remaining(deadline) {
  return deadline ? deadline - Date.now() : Infinity;
}

function decodeHtml(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripTags(html) {
  return decodeHtml(String(html).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim();
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

function changes(r) {
  return Number((r && r.meta && r.meta.changes) || 0);
}

// ---------------------------------------------------------------------------
// D1: схема + міграція
// ---------------------------------------------------------------------------

const SCHEMA = [
  {
    table: "subscribers",
    create: `CREATE TABLE IF NOT EXISTS subscribers (
               chat_id INTEGER PRIMARY KEY,
               queue TEXT NOT NULL,
               created_at INTEGER,
               updated_at INTEGER
             )`,
    cols: { created_at: "INTEGER", updated_at: "INTEGER" },
  },
  {
    table: "schedule_cache",
    create: `CREATE TABLE IF NOT EXISTS schedule_cache (
               post_id INTEGER NOT NULL,
               image_hash TEXT NOT NULL,
               image_url TEXT NOT NULL,
               file_ids_json TEXT,
               broadcast_done INTEGER DEFAULT 0,
               broadcast_offset INTEGER,
               post_text TEXT,
               fetched_at INTEGER,
               sent INTEGER DEFAULT 0,
               failed INTEGER DEFAULT 0,
               PRIMARY KEY (post_id, image_hash)
             )`,
    cols: {
      image_hash: "TEXT",
      image_url: "TEXT",
      file_ids_json: "TEXT",
      broadcast_done: "INTEGER DEFAULT 0",
      broadcast_offset: "INTEGER",
      post_text: "TEXT",
      fetched_at: "INTEGER",
      sent: "INTEGER DEFAULT 0",
      failed: "INTEGER DEFAULT 0",
    },
  },
  {
    table: "state",
    create: `CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT)`,
    cols: {},
  },
];

async function ensureSchema(env) {
  if (schemaReady) return;
  if (!env.DB) throw new Error("D1 binding DB is missing");
  for (const t of SCHEMA) {
    await env.DB.prepare(t.create).run();
    const { results } = await env.DB.prepare(`PRAGMA table_info(${t.table})`).all();
    const have = new Set((results || []).map((r) => r.name));
    for (const [col, type] of Object.entries(t.cols)) {
      if (have.has(col)) continue;
      try {
        await env.DB.prepare(`ALTER TABLE ${t.table} ADD COLUMN ${col} ${type}`).run();
        slog("SCHEMA", `added ${t.table}.${col}`);
      } catch (e) {
        slog("SCHEMA", `cannot add ${t.table}.${col}: ${errText(e)}`);
      }
    }
  }
  schemaReady = true;
}

async function getState(env, key) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

async function setState(env, key, value) {
  const r = await env.DB.prepare("UPDATE state SET value = ? WHERE key = ?").bind(String(value), key).run();
  if (changes(r) === 0) {
    await env.DB.prepare("INSERT INTO state (key, value) VALUES (?, ?)").bind(key, String(value)).run();
  }
}

async function delState(env, key) {
  await env.DB.prepare("DELETE FROM state WHERE key = ?").bind(key).run();
}

async function acquireLock(env, name, ttlMs) {
  const key = `lock:${name}`;
  const now = Date.now();
  const r = await env.DB.prepare(
    "UPDATE state SET value = ? WHERE key = ? AND CAST(value AS INTEGER) < ?"
  )
    .bind(String(now), key, now - ttlMs)
    .run();
  if (changes(r) > 0) return true;
  if ((await getState(env, key)) !== null) return false;
  try {
    await env.DB.prepare("INSERT INTO state (key, value) VALUES (?, ?)").bind(key, String(now)).run();
    return true;
  } catch {
    return false;
  }
}

async function releaseLock(env, name) {
  await delState(env, `lock:${name}`);
}

async function setSubscriber(env, chatId, queue) {
  const now = Date.now();
  const r = await env.DB.prepare("UPDATE subscribers SET queue = ?, updated_at = ? WHERE chat_id = ?")
    .bind(queue, now, chatId)
    .run();
  if (changes(r) === 0) {
    await env.DB.prepare(
      "INSERT INTO subscribers (chat_id, queue, created_at, updated_at) VALUES (?, ?, ?, ?)"
    )
      .bind(chatId, queue, now, now)
      .run();
  }
  slog("SUB", `chat=${chatId} queue=${queue}`);
}

async function getSubscriber(env, chatId) {
  return env.DB.prepare("SELECT chat_id, queue FROM subscribers WHERE chat_id = ?").bind(chatId).first();
}

async function removeSubscriber(env, chatId) {
  await env.DB.prepare("DELETE FROM subscribers WHERE chat_id = ?").bind(chatId).run();
  await delState(env, `pending:${chatId}`);
  slog("SUB", `removed chat=${chatId}`);
}

const SCHED_COLS =
  "post_id, image_hash, image_url, file_ids_json, broadcast_done, broadcast_offset, sent, failed, fetched_at";

async function getLatestSchedule(env) {
  return env.DB.prepare(
    `SELECT ${SCHED_COLS} FROM schedule_cache
     ORDER BY post_id DESC, COALESCE(fetched_at, 0) DESC LIMIT 1`
  ).first();
}

async function getSchedule(env, postId, hash) {
  return env.DB.prepare(`SELECT ${SCHED_COLS} FROM schedule_cache WHERE post_id = ? AND image_hash = ?`)
    .bind(postId, hash)
    .first();
}

function readFileIds(env, sched) {
  try {
    const obj = JSON.parse((sched && sched.file_ids_json) || "{}");
    if (obj && obj.v === cropVersion(env) && obj.ids && typeof obj.ids === "object") return obj.ids;
  } catch {
    /* ignore */
  }
  return {};
}

async function saveFileId(env, sched, queue, fileId) {
  const fresh = await getSchedule(env, sched.post_id, sched.image_hash);
  const ids = readFileIds(env, fresh || sched);
  ids[queue] = fileId;
  const payload = JSON.stringify({ v: cropVersion(env), ids });
  await env.DB.prepare("UPDATE schedule_cache SET file_ids_json = ? WHERE post_id = ? AND image_hash = ?")
    .bind(payload, sched.post_id, sched.image_hash)
    .run();
  sched.file_ids_json = payload;
}

async function dropFileId(env, sched, queue) {
  const fresh = await getSchedule(env, sched.post_id, sched.image_hash);
  const ids = readFileIds(env, fresh || sched);
  delete ids[queue];
  const payload = JSON.stringify({ v: cropVersion(env), ids });
  await env.DB.prepare("UPDATE schedule_cache SET file_ids_json = ? WHERE post_id = ? AND image_hash = ?")
    .bind(payload, sched.post_id, sched.image_hash)
    .run();
  sched.file_ids_json = payload;
}

/** Записує графік у кеш. Повертає { sched, isNew }. */
async function upsertSchedule(env, post, imageUrl, hash) {
  const now = Date.now();
  const existing = await getSchedule(env, post.id, hash);
  if (existing) {
    await env.DB.prepare(
      "UPDATE schedule_cache SET image_url = ?, fetched_at = ? WHERE post_id = ? AND image_hash = ?"
    )
      .bind(imageUrl, now, post.id, hash)
      .run();
    existing.image_url = imageUrl;
    existing.fetched_at = now;
    return { sched: existing, isNew: false };
  }

  const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM schedule_cache").first();
  const firstEver = !cnt || Number(cnt.c) === 0;
  // Найперший графік після деплою не розсилаємо масово (його отримують через /now, /queue)
  const done = firstEver ? 1 : 0;
  const text = (post.text || "").slice(0, 1000);

  try {
    await env.DB.prepare(
      `INSERT INTO schedule_cache
         (post_id, image_hash, image_url, file_ids_json, broadcast_done, broadcast_offset,
          post_text, fetched_at, sent, failed)
       VALUES (?, ?, ?, '{}', ?, NULL, ?, ?, 0, 0)`
    )
      .bind(post.id, hash, imageUrl, done, text, now)
      .run();
  } catch (e) {
    // Стара схема з PRIMARY KEY(post_id): пост відредагували — оновлюємо рядок
    slog("CACHE", `insert failed (${errText(e).split("\n")[0]}), updating by post_id`);
    await env.DB.prepare(
      `UPDATE schedule_cache SET image_hash = ?, image_url = ?, file_ids_json = '{}',
         broadcast_done = ?, broadcast_offset = NULL, post_text = ?, fetched_at = ?, sent = 0, failed = 0
       WHERE post_id = ?`
    )
      .bind(hash, imageUrl, done, text, now, post.id)
      .run();
  }

  // Старі незавершені розсилки більше не актуальні
  await env.DB.prepare(
    "UPDATE schedule_cache SET broadcast_done = 1 WHERE broadcast_done = 0 AND NOT (post_id = ? AND image_hash = ?)"
  )
    .bind(post.id, hash)
    .run();
  await env.DB.prepare("DELETE FROM schedule_cache WHERE broadcast_done = 1 AND COALESCE(fetched_at, 0) < ?")
    .bind(now - 14 * 24 * 3600 * 1000)
    .run();

  const sched = await getSchedule(env, post.id, hash);
  slog("CACHE", `new schedule post=${post.id} hash=${hash} first_ever=${firstEver}`);
  return { sched, isNew: !firstEver };
}

// ---------------------------------------------------------------------------
// Telegram API
// ---------------------------------------------------------------------------

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) slog("TG", `${method} failed chat=${payload && payload.chat_id} ${res.status} ${data.description}`);
  return data;
}

async function tgForm(env, method, form) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) slog("TG", `${method}(form) failed ${res.status} ${data.description}`);
  return data;
}

function tgFailure(data) {
  const out = { ok: false, error: (data && data.description) || "telegram error" };
  const code = data && data.error_code;
  if (code === 429) out.retry_after = (data.parameters && data.parameters.retry_after) || 5;
  if (code === 403 || /chat not found|user is deactivated|bot was blocked|bot was kicked/i.test(out.error)) {
    out.blocked = true;
  }
  return out;
}

function queueKeyboard(current) {
  const rows = [];
  for (let i = 0; i < QUEUES.length; i += 3) {
    rows.push(
      QUEUES.slice(i, i + 3).map((q) => ({
        text: q === current ? `✅ ${q}` : q,
        callback_data: `q:${q}`,
      }))
    );
  }
  return { inline_keyboard: rows };
}

function mainKeyboard() {
  return {
    keyboard: [[{ text: BTN_NOW }, { text: BTN_RELOAD }], [{ text: BTN_QUEUE }]],
    resize_keyboard: true,
    is_persistent: true,
  };
}

async function sendText(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}

async function setupWebhook(env, origin) {
  const hook = await tg(env, "setWebhook", {
    url: `${origin}/webhook`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "my_chat_member"],
    drop_pending_updates: true,
  });
  const cmds = await tg(env, "setMyCommands", {
    commands: [
      { command: "queue", description: "Обрати / змінити чергу" },
      { command: "now", description: "Поточний графік моєї черги" },
      { command: "reload", description: "Перечитати канал і надіслати свіжий графік" },
      { command: "status", description: "Моя підписка" },
      { command: "stop", description: "Відписатися" },
      { command: "help", description: "Довідка" },
    ],
  });
  const info = await tg(env, "getWebhookInfo", {});
  slog("SETUP", `webhook ok=${hook.ok} commands ok=${cmds.ok}`);
  return { ok: !!hook.ok, webhook: hook, commands: cmds, info, version: cropVersion(env) };
}

// ---------------------------------------------------------------------------
// Канал t.me/s/<channel>
// ---------------------------------------------------------------------------

async function fetchChannelPosts(env) {
  const channel = String(env.CHANNEL || "").replace(/^@/, "").trim();
  if (!channel) throw new Error("CHANNEL is not set");
  const res = await fetchWithTimeout(
    `https://t.me/s/${encodeURIComponent(channel)}?_=${Date.now()}`,
    {
      headers: { "User-Agent": UA, "Accept-Language": "uk,en;q=0.8", "Cache-Control": "no-cache" },
      cf: { cacheTtl: 0, cacheEverything: false },
    },
    15000
  );
  if (!res.ok) throw new Error(`t.me/s/${channel} HTTP ${res.status}`);
  return parseChannelHtml(await res.text());
}

function parseChannelHtml(html) {
  const posts = [];
  const parts = html.split('data-post="').slice(1);
  for (const part of parts) {
    const m = part.match(/^[^"/]+\/(\d+)"/);
    if (!m) continue;
    const photos = [];
    const re = /tgme_widget_message_photo_wrap[^>]*?background-image:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
    let pm;
    while ((pm = re.exec(part)) !== null) {
      const u = decodeHtml(pm[1]);
      if (u.startsWith("//")) photos.push(`https:${u}`);
      else if (u.startsWith("http")) photos.push(u);
    }
    const tm = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    posts.push({ id: Number(m[1]), photos, text: tm ? stripTags(tm[1]) : "" });
  }
  posts.sort((a, b) => a.id - b.id);
  return posts;
}

function isSchedulePost(env, post) {
  if (!post.photos.length) return false;
  const kw = String(env.KEYWORDS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!kw.length) return true;
  const t = post.text.toLowerCase();
  return kw.some((k) => t.includes(k));
}

/** Читає канал і оновлює schedule_cache. */
async function checkChannel(env) {
  const posts = await fetchChannelPosts(env);
  const candidates = posts.filter((p) => isSchedulePost(env, p));
  slog("CHANNEL", `posts=${posts.length} with_schedule=${candidates.length}`);
  const latest = candidates[candidates.length - 1];
  if (!latest) return { status: "no_schedule_post", sched: null, isNew: false };

  const imageUrl = latest.photos[0];
  const imgRes = await fetchWithTimeout(imageUrl, { headers: { "User-Agent": UA } }, 15000);
  if (!imgRes.ok) throw new Error(`image HTTP ${imgRes.status} ${imageUrl}`);
  const hash = (await sha256Hex(await imgRes.arrayBuffer())).slice(0, 32);

  const { sched, isNew } = await upsertSchedule(env, latest, imageUrl, hash);
  slog("CHANNEL", `latest post=${latest.id} hash=${hash} new=${isNew} host=${new URL(imageUrl).hostname}`);
  return { status: isNew ? "new_schedule" : "unchanged", sched, isNew };
}

// ---------------------------------------------------------------------------
// Cropper
// ---------------------------------------------------------------------------

async function warmUpCropper(env, timeoutMs = 60000) {
  const t0 = Date.now();
  try {
    const r = await fetchWithTimeout(`${cropperBase(env)}/health`, {}, timeoutMs);
    slog("CROPPER", `health status=${r.status} ms=${Date.now() - t0}`);
    return r.ok;
  } catch (e) {
    slog("CROPPER", `health failed ms=${Date.now() - t0} ${String((e && e.message) || e)}`);
    return false;
  }
}

/** -> { buf } | { error, status?, permanent?, timeout? } */
async function fetchCrop(env, imageUrl, queue, { debug = false, deadline = null } = {}) {
  if (!cropperBase(env)) return { error: "CROPPER_URL is not set", permanent: true };
  const url = cropUrl(env, imageUrl, queue, debug);
  let last = { error: "no attempt" };
  for (let attempt = 1; attempt <= 3; attempt++) {
    const left = remaining(deadline);
    if (left < 4000) return { error: "deadline", timeout: true };
    const timeoutMs = Math.min(attempt === 1 ? 65000 : 35000, left - 2000);
    const t0 = Date.now();
    try {
      const res = await fetchWithTimeout(url, { headers: { "User-Agent": UA } }, timeoutMs);
      const type = res.headers.get("content-type") || "";
      if (res.ok && type.startsWith("image/")) {
        const buf = await res.arrayBuffer();
        slog("CROP", `ok queue=${queue} attempt=${attempt} bytes=${buf.byteLength} ms=${Date.now() - t0}`);
        if (buf.byteLength > 500) return { buf };
        last = { error: "empty image" };
      } else {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        slog("CROP", `fail queue=${queue} attempt=${attempt} status=${res.status} type=${type} body=${body}`);
        last = { error: `cropper HTTP ${res.status}: ${body}`, status: res.status };
        if (res.status >= 400 && res.status < 500) {
          last.permanent = true; // напр. Host not allowed / bad queue — повтор не допоможе
          return last;
        }
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      slog("CROP", `error queue=${queue} attempt=${attempt} ms=${Date.now() - t0} ${msg}`);
      last = { error: msg, timeout: /timeout|abort/i.test(msg) };
    }
    if (remaining(deadline) < 6000) return { ...last, timeout: true };
    await sleep(1500 * attempt);
  }
  return last;
}

// ---------------------------------------------------------------------------
// Надсилання фото черги
// ---------------------------------------------------------------------------

/**
 * -> { ok, via } | { ok:false, error, blocked?, retry_after?, timeout?, permanent? }
 * fresh=true — ігнорувати збережений file_id і обрізати заново.
 */
async function sendQueuePhoto(env, chatId, sched, queue, { fresh = false, deadline = null } = {}) {
  const caption = `Черга ${queue}`;

  if (!fresh) {
    const fid = readFileIds(env, sched)[queue];
    if (fid) {
      const data = await tg(env, "sendPhoto", { chat_id: chatId, photo: fid, caption });
      if (data.ok) {
        slog("SEND", `chat=${chatId} queue=${queue} via=file_id`);
        return { ok: true, via: "file_id" };
      }
      const f = tgFailure(data);
      if (f.retry_after || f.blocked) return f;
      await dropFileId(env, sched, queue);
    }
  }

  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_photo" }).catch(() => null);

  const crop = await fetchCrop(env, sched.image_url, queue, { deadline });
  if (crop.buf) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", caption);
    form.append("photo", new Blob([crop.buf], { type: "image/jpeg" }), `queue_${queue}.jpg`);
    const data = await tgForm(env, "sendPhoto", form);
    if (data.ok) {
      const sizes = (data.result && data.result.photo) || [];
      const best = sizes[sizes.length - 1];
      if (best && best.file_id) await saveFileId(env, sched, queue, best.file_id);
      slog("SEND", `chat=${chatId} queue=${queue} via=upload`);
      return { ok: true, via: "upload" };
    }
    return tgFailure(data);
  }

  if (crop.permanent) {
    await notifyAdmin(env, `Cropper відхилив запит (черга ${queue}): ${crop.error}`);
    return { ok: false, error: crop.error, permanent: true };
  }
  if (crop.timeout && deadline) {
    return { ok: false, error: crop.error, timeout: true };
  }

  // Запасний шлях: Telegram сам забирає картинку за URL (v=CROP_VERSION ламає його кеш)
  const data = await tg(env, "sendPhoto", {
    chat_id: chatId,
    photo: cropUrl(env, sched.image_url, queue, false),
    caption,
  });
  if (data.ok) {
    const sizes = (data.result && data.result.photo) || [];
    const best = sizes[sizes.length - 1];
    if (best && best.file_id) await saveFileId(env, sched, queue, best.file_id);
    slog("SEND", `chat=${chatId} queue=${queue} via=url_fallback`);
    return { ok: true, via: "url" };
  }
  const f = tgFailure(data);
  f.error = `crop: ${crop.error}; url: ${f.error}`;
  return f;
}

// ---------------------------------------------------------------------------
// Доставка одному користувачу (з чергою очікування)
// ---------------------------------------------------------------------------

async function addPending(env, chatId, queue, fresh) {
  const prev = await getState(env, `pending:${chatId}`);
  let attempts = 0;
  let ts = Date.now();
  if (prev) {
    try {
      const p = JSON.parse(prev);
      attempts = Number(p.attempts) || 0;
      ts = Number(p.ts) || ts;
    } catch {
      /* ignore */
    }
  }
  await setState(env, `pending:${chatId}`, JSON.stringify({ queue, fresh: !!fresh, ts, attempts }));
  slog("PENDING", `queued chat=${chatId} queue=${queue} attempts=${attempts}`);
}

/**
 * Надіслати поточний графік черги. deadline != null — ми у webhook (обмежений час):
 * якщо не встигаємо — ставимо в pending, і cron доставить.
 * -> "sent" | "pending" | "failed" | "blocked" | "no_schedule"
 */
async function deliverToUser(env, chatId, queue, { deadline = null, fresh = false, refresh = false } = {}) {
  let sched = refresh ? null : await getLatestSchedule(env);
  if (!sched) {
    try {
      const r = await checkChannel(env);
      sched = r.sched || (await getLatestSchedule(env));
    } catch (e) {
      slog("CHANNEL", `on-demand check failed: ${errText(e)}`);
      sched = await getLatestSchedule(env);
    }
  }
  if (!sched) {
    await sendText(env, chatId, "Актуального графіка в каналі поки немає — надішлю, щойно з'явиться.");
    return "no_schedule";
  }

  const r = await sendQueuePhoto(env, chatId, sched, queue, { fresh, deadline });
  if (r.ok) {
    await delState(env, `pending:${chatId}`);
    return "sent";
  }
  if (r.blocked) {
    await removeSubscriber(env, chatId);
    return "blocked";
  }
  if (deadline && (r.timeout || r.retry_after || !r.permanent)) {
    await addPending(env, chatId, queue, fresh);
    await sendText(
      env,
      chatId,
      `⏳ Готую графік для черги ${queue} — сервер обрізки прокидається. Фото прийде за 1–3 хв.`
    );
    return "pending";
  }
  slog("SEND", `failed chat=${chatId} queue=${queue} ${r.error}`);
  if (deadline) {
    await sendText(env, chatId, "Не вдалося підготувати зображення. Спробуйте /reload трохи згодом.");
    await notifyAdmin(env, `Доставка chat=${chatId} queue=${queue}: ${r.error}`);
  }
  return "failed";
}

async function processPending(env, limit = 25) {
  const { results } = await env.DB.prepare("SELECT key, value FROM state WHERE key LIKE 'pending:%' LIMIT ?")
    .bind(limit)
    .all();
  const rows = results || [];
  let sent = 0;
  for (const row of rows) {
    const chatId = Number(row.key.slice("pending:".length));
    let p = null;
    try {
      p = JSON.parse(row.value);
    } catch {
      /* ignore */
    }
    const queue = p && normalizeQueue(p.queue);
    if (!chatId || !queue) {
      await delState(env, row.key);
      continue;
    }
    const tooOld = Date.now() - (Number(p.ts) || 0) > PENDING_MAX_AGE_MS;
    if (tooOld || (Number(p.attempts) || 0) >= PENDING_MAX_ATTEMPTS) {
      await delState(env, row.key);
      await sendText(env, chatId, "Не вдалося підготувати графік 😔 Спробуйте /reload трохи згодом.");
      slog("PENDING", `gave up chat=${chatId} queue=${queue}`);
      continue;
    }
    const status = await deliverToUser(env, chatId, queue, { fresh: !!p.fresh });
    if (status === "sent") sent += 1;
    if (status === "failed") {
      p.attempts = (Number(p.attempts) || 0) + 1;
      await setState(env, row.key, JSON.stringify(p));
    }
    if (status === "no_schedule") await delState(env, row.key);
    slog("PENDING", `chat=${chatId} queue=${queue} -> ${status}`);
  }
  return { pending: rows.length, sent };
}

// ---------------------------------------------------------------------------
// Cron: перевірка каналу, pending, розсилка
// ---------------------------------------------------------------------------

async function runCron(env, { force = false } = {}) {
  await ensureSchema(env);
  const result = { version: cropVersion(env) };

  if (!(await acquireLock(env, "cron", 5 * 60 * 1000))) {
    slog("CRON", "skipped: locked");
    return { ...result, status: "locked" };
  }
  try {
    // Пінг тримає Render «теплим» і будить його перед роботою
    result.cropper = await warmUpCropper(env);

    try {
      const c = await checkChannel(env);
      result.status = c.status;
      result.post_id = c.sched && c.sched.post_id;
      if (force && c.sched) {
        await resetBroadcast(env, c.sched);
        result.status = "forced";
      }
    } catch (e) {
      result.status = "check_failed";
      result.error = String((e && e.message) || e);
      await reportError(env, "CHECK", e);
    }

    result.pending = await processPending(env);

    const sched = await getLatestSchedule(env);
    if (sched && Number(sched.broadcast_done) === 0) {
      result.broadcast = await continueBroadcast(env, sched);
    }
    slog("CRON", JSON.stringify(result));
    return result;
  } finally {
    await releaseLock(env, "cron");
  }
}

async function resetBroadcast(env, sched) {
  await env.DB.prepare(
    `UPDATE schedule_cache SET file_ids_json = '{}', broadcast_done = 0, broadcast_offset = NULL,
       sent = 0, failed = 0 WHERE post_id = ? AND image_hash = ?`
  )
    .bind(sched.post_id, sched.image_hash)
    .run();
  slog("BROADCAST", `reset post=${sched.post_id}`);
}

async function continueBroadcast(env, sched) {
  const batch = Math.max(1, Math.min(500, Number(env.BATCH_SIZE) || 25));
  const offset = sched.broadcast_offset;
  const stmt =
    offset === null || offset === undefined
      ? env.DB.prepare("SELECT chat_id, queue FROM subscribers ORDER BY chat_id LIMIT ?").bind(batch)
      : env.DB.prepare("SELECT chat_id, queue FROM subscribers WHERE chat_id > ? ORDER BY chat_id LIMIT ?").bind(
          offset,
          batch
        );
  const { results } = await stmt.all();
  const rows = results || [];
  let sent = Number(sched.sent) || 0;
  let failed = Number(sched.failed) || 0;

  const save = async (cursor, done) => {
    await env.DB.prepare(
      `UPDATE schedule_cache SET broadcast_offset = ?, broadcast_done = ?, sent = ?, failed = ?
       WHERE post_id = ? AND image_hash = ?`
    )
      .bind(cursor, done ? 1 : 0, sent, failed, sched.post_id, sched.image_hash)
      .run();
  };

  let cursor = offset === undefined ? null : offset;
  for (const row of rows) {
    const queue = normalizeQueue(row.queue);
    if (queue) {
      const r = await sendQueuePhoto(env, row.chat_id, sched, queue);
      if (r.ok) {
        sent += 1;
      } else if (r.retry_after) {
        await save(cursor, false);
        slog("BROADCAST", `rate limited retry_after=${r.retry_after}, cursor=${cursor}`);
        return { done: false, sent, failed, rate_limited: r.retry_after };
      } else {
        failed += 1;
        slog("BROADCAST", `fail chat=${row.chat_id} queue=${queue} ${r.error}`);
        if (r.blocked) await removeSubscriber(env, row.chat_id);
      }
    }
    cursor = row.chat_id;
    await save(cursor, false);
  }

  const done = rows.length < batch;
  await save(cursor, done);
  slog("BROADCAST", `post=${sched.post_id} batch=${rows.length} sent=${sent} failed=${failed} done=${done}`);
  if (done && failed > 0) {
    await notifyAdmin(env, `Розсилка поста №${sched.post_id}: ✅ ${sent}, ❌ ${failed}`);
  }
  return { done, sent, failed };
}

// ---------------------------------------------------------------------------
// Діагностика
// ---------------------------------------------------------------------------

async function diagnostics(env) {
  await ensureSchema(env);
  const out = { version: cropVersion(env), cropper_url: cropperBase(env), channel: env.CHANNEL || null };
  const subs = await env.DB.prepare("SELECT COUNT(*) AS c FROM subscribers").first();
  const pend = await env.DB.prepare("SELECT COUNT(*) AS c FROM state WHERE key LIKE 'pending:%'").first();
  out.subscribers = subs ? Number(subs.c) : 0;
  out.pending = pend ? Number(pend.c) : 0;

  const t0 = Date.now();
  out.cropper_health = (await warmUpCropper(env, 65000)) ? `ok ${Date.now() - t0}ms` : `fail ${Date.now() - t0}ms`;

  const sched = await getLatestSchedule(env);
  if (sched) {
    out.schedule = {
      post_id: sched.post_id,
      image_hash: sched.image_hash,
      image_host: (() => {
        try {
          return new URL(sched.image_url).hostname;
        } catch {
          return null;
        }
      })(),
      broadcast_done: sched.broadcast_done,
      broadcast_offset: sched.broadcast_offset,
      sent: sched.sent,
      failed: sched.failed,
      cached_file_ids: Object.keys(readFileIds(env, sched)),
    };
    try {
      const r = await fetchWithTimeout(
        `${cropperBase(env)}/layout?url=${encodeURIComponent(sched.image_url)}`,
        {},
        65000
      );
      const body = await r.text();
      if (r.ok) {
        const lay = JSON.parse(body);
        out.layout = {
          method: lay.method,
          r_mean: lay.r_mean,
          legend_top: lay.legend_top,
          header_bottom: lay.header_bottom,
          size: lay.size,
        };
      } else {
        out.layout = { error: `HTTP ${r.status}: ${body.slice(0, 300)}` };
      }
    } catch (e) {
      out.layout = { error: String((e && e.message) || e) };
    }
    out.preview_example = cropUrl(env, sched.image_url, "3.2", true);
  } else {
    out.schedule = null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Обробка оновлень Telegram
// ---------------------------------------------------------------------------

function isAdmin(env, chatId) {
  return !!env.ADMIN_CHAT_ID && String(chatId) === String(env.ADMIN_CHAT_ID);
}

async function handleUpdate(env, update, deadline) {
  await ensureSchema(env);

  if (update.callback_query) return handleCallback(env, update.callback_query, deadline);

  if (update.my_chat_member) {
    const st = update.my_chat_member.new_chat_member && update.my_chat_member.new_chat_member.status;
    if (st === "kicked" || st === "left") await removeSubscriber(env, update.my_chat_member.chat.id);
    return;
  }

  const msg = update.message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  if (!text) return;

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.startsWith("/") ? rawCmd.toLowerCase().replace(/@.+$/, "") : null;
  slog("UPDATE", `chat=${chatId} text=${JSON.stringify(text.slice(0, 60))}`);

  // Кнопки нижньої клавіатури
  if (text === BTN_NOW) return cmdNow(env, chatId, deadline);
  if (text === BTN_RELOAD) return cmdReload(env, chatId, [], deadline);
  if (text === BTN_QUEUE) return askQueue(env, chatId);

  if (cmd) {
    switch (cmd) {
      case "/start": {
        const q = normalizeQueue(args[0]);
        if (q) return chooseQueue(env, chatId, q, deadline);
        await sendText(env, chatId, HELP_TEXT, { reply_markup: mainKeyboard() });
        return askQueue(env, chatId);
      }
      case "/queue":
      case "/change":
      case "/q": {
        const q = normalizeQueue(args[0]);
        if (q) return chooseQueue(env, chatId, q, deadline);
        if (args[0]) await sendText(env, chatId, `Не знаю черги «${args[0]}». Оберіть зі списку:`);
        return askQueue(env, chatId);
      }
      case "/now":
        return cmdNow(env, chatId, deadline);
      case "/reload":
      case "/refresh":
        return cmdReload(env, chatId, args, deadline);
      case "/status":
        return cmdStatus(env, chatId);
      case "/stop":
        await removeSubscriber(env, chatId);
        return sendText(env, chatId, "Підписку скасовано. Повернутися: /queue", {
          reply_markup: { remove_keyboard: true },
        });
      case "/help":
        return sendText(env, chatId, HELP_TEXT, { reply_markup: mainKeyboard() });
      case "/version":
        return sendText(env, chatId, `CROP_VERSION=${cropVersion(env)}`);
      case "/debug":
        if (isAdmin(env, chatId)) return cmdDebug(env, chatId, args, deadline);
        break;
      case "/diag":
        if (isAdmin(env, chatId)) {
          const d = await diagnostics(env);
          return sendText(env, chatId, `<pre>${escapeHtml(JSON.stringify(d, null, 2)).slice(0, 3800)}</pre>`, {
            parse_mode: "HTML",
          });
        }
        break;
      default:
        break;
    }
    if (msg.chat.type === "private") return sendText(env, chatId, `Невідома команда.\n\n${HELP_TEXT}`);
    return;
  }

  // Просто написали «3.2» або «32»
  const plain = normalizeQueue(text);
  if (plain) return chooseQueue(env, chatId, plain, deadline);

  if (msg.chat.type === "private") return askQueue(env, chatId);
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function handleCallback(env, cq, deadline) {
  const data = cq.data || "";
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  if (!chatId) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id });

  if (data.startsWith("q:")) {
    const queue = normalizeQueue(data.slice(2));
    if (!queue) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Невідома черга" });
    await setSubscriber(env, chatId, queue);
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: `Черга ${queue}` });
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: cq.message.message_id,
      text: `✅ Ваша черга: ${queue}. Нові графіки надсилатиму автоматично.`,
    });
    await sendText(env, chatId, "Кнопки внизу: графік, оновлення, зміна черги.", { reply_markup: mainKeyboard() });
    return deliverToUser(env, chatId, queue, { deadline });
  }

  return tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
}

async function askQueue(env, chatId) {
  const sub = await getSubscriber(env, chatId);
  return sendText(
    env,
    chatId,
    sub ? `Ваша черга: ${sub.queue}. Оберіть іншу, якщо потрібно:` : "Оберіть свою чергу:",
    { reply_markup: queueKeyboard(sub && sub.queue) }
  );
}

async function chooseQueue(env, chatId, queue, deadline) {
  await setSubscriber(env, chatId, queue);
  await sendText(env, chatId, `✅ Ваша черга: ${queue}. Нові графіки надсилатиму автоматично.`, {
    reply_markup: mainKeyboard(),
  });
  return deliverToUser(env, chatId, queue, { deadline });
}

async function cmdNow(env, chatId, deadline) {
  const sub = await getSubscriber(env, chatId);
  if (!sub) return askQueue(env, chatId);
  return deliverToUser(env, chatId, sub.queue, { deadline });
}

async function cmdStatus(env, chatId) {
  const sub = await getSubscriber(env, chatId);
  const sched = await getLatestSchedule(env);
  const pending = await getState(env, `pending:${chatId}`);
  const lines = [sub ? `Ваша черга: ${sub.queue}` : "Ви не підписані. Оберіть чергу: /queue"];
  if (sched) lines.push(`Останній графік: пост №${sched.post_id}`);
  if (pending) lines.push("⏳ Фото готується й незабаром прийде.");
  return sendText(env, chatId, lines.join("\n"));
}

async function cmdReload(env, chatId, args, deadline) {
  // Адмін: /reload all — перерозіслати поточний графік усім (заново обрізаючи)
  if (args[0] === "all" && isAdmin(env, chatId)) {
    const c = await checkChannel(env).catch((e) => ({ error: String((e && e.message) || e) }));
    const sched = (c && c.sched) || (await getLatestSchedule(env));
    if (!sched) return sendText(env, chatId, `Графіка немає. ${c && c.error ? c.error : ""}`);
    await resetBroadcast(env, sched);
    return sendText(env, chatId, `🔁 Перерозсилку поста №${sched.post_id} запущено — піде з найближчим cron (≤2 хв).`);
  }

  const sub = await getSubscriber(env, chatId);
  const queue = normalizeQueue(args[0]) || (sub && sub.queue);
  if (!queue) return askQueue(env, chatId);
  if (!sub) await setSubscriber(env, chatId, queue);

  await sendText(env, chatId, `🔄 Перечитую канал і готую свіжий графік для черги ${queue}…`);
  slog("RELOAD", `chat=${chatId} queue=${queue}`);
  return deliverToUser(env, chatId, queue, { deadline, fresh: true, refresh: true });
}

async function cmdDebug(env, chatId, args, deadline) {
  const queue = normalizeQueue(args[0]) || "3.2";
  const sched = await getLatestSchedule(env);
  if (!sched) return sendText(env, chatId, "Графіка ще немає в кеші. Спробуйте /reload.");
  const crop = await fetchCrop(env, sched.image_url, queue, { debug: true, deadline });
  if (!crop.buf) return sendText(env, chatId, `Cropper: ${crop.error}`);
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", `debug ${queue} · post ${sched.post_id} · v=${cropVersion(env)}`);
  form.append("document", new Blob([crop.buf], { type: "image/png" }), `debug_${queue}.png`);
  return tgForm(env, "sendDocument", form);
}
