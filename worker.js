/**
 * poltava-svitlo-bot — Cloudflare Worker
 *
 * Bindings / vars (wrangler.toml або Dashboard):
 *   DB              — D1 (таблиці subscribers, schedule_cache, state; створюються автоматично)
 *   BOT_TOKEN       — secret, токен бота
 *   CHANNEL         — username каналу без @ (парситься https://t.me/s/<CHANNEL>)
 *   CROPPER_URL     — https://poltava-cropper.onrender.com (без / в кінці)
 *   WEBHOOK_SECRET  — secret, довільний рядок (захищає /webhook, /setup, /check)
 *   ADMIN_CHAT_ID   — (необов'язково) chat_id адміна для /debug і звітів про помилки
 *   KEYWORDS        — (необов'язково) через кому; пост з фото рахується графіком,
 *                     якщо текст містить хоча б одне слово. Порожньо = будь-який пост з фото.
 *   BATCH_SIZE      — (необов'язково) скільки підписників обробляти за один запуск cron (деф. 20)
 *   CROP_VERSION    — (необов'язково) перекриває константу нижче
 *
 * Cron: [triggers] crons = ["*\/2 * * * *"]
 */

const CROP_VERSION = "2026-12-21.2";

const QUEUES = [
  "1.1", "1.2", "2.1", "2.2", "3.1", "3.2",
  "4.1", "4.2", "5.1", "5.2", "6.1", "6.2",
];

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

let schemaReady = false;

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/health" || path === "/") {
        return json({ ok: true, version: cropVersion(env) });
      }

      if (path === "/webhook" && request.method === "POST") {
        if (env.WEBHOOK_SECRET) {
          const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
          if (got !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
        }
        const update = await request.json().catch(() => null);
        if (update) {
          ctx.waitUntil(
            handleUpdate(env, update).catch((e) => console.log("[UPDATE_ERROR]", e && e.stack ? e.stack : e))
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
        const force = url.searchParams.get("force") === "1";
        return json(await runCheck(env, { force }));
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
      console.log("[FETCH_ERROR]", e && e.stack ? e.stack : e);
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runCheck(env, {}).catch((e) => console.log("[CRON_ERROR]", e && e.stack ? e.stack : e))
    );
  },
};

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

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
  return String(env.CROPPER_URL || "").replace(/\/+$/, "");
}

function cropUrl(env, imageUrl, queue, debug = false) {
  const p = new URLSearchParams({
    url: imageUrl,
    queue,
    v: cropVersion(env),
  });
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
  const t = setTimeout(() => ctrl.abort("timeout"), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS subscribers (
         chat_id INTEGER PRIMARY KEY,
         queue TEXT NOT NULL,
         created_at INTEGER,
         updated_at INTEGER
       )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS schedule_cache (
         post_id INTEGER NOT NULL,
         image_hash TEXT NOT NULL,
         image_url TEXT NOT NULL,
         post_text TEXT,
         fetched_at INTEGER,
         PRIMARY KEY (post_id, image_hash)
       )`
    ),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT)`),
  ]);
  schemaReady = true;
}

async function getState(env, key) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

async function setState(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(key, String(value))
    .run();
}

async function delState(env, key) {
  await env.DB.prepare("DELETE FROM state WHERE key = ?").bind(key).run();
}

async function getStateJson(env, key) {
  const v = await getState(env, key);
  if (!v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

async function setSubscriber(env, chatId, queue) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO subscribers (chat_id, queue, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET queue = excluded.queue, updated_at = excluded.updated_at`
  )
    .bind(chatId, queue, now, now)
    .run();
}

async function getSubscriber(env, chatId) {
  return env.DB.prepare("SELECT chat_id, queue FROM subscribers WHERE chat_id = ?").bind(chatId).first();
}

async function removeSubscriber(env, chatId) {
  await env.DB.prepare("DELETE FROM subscribers WHERE chat_id = ?").bind(chatId).run();
}

async function getLatestSchedule(env) {
  return env.DB.prepare(
    "SELECT post_id, image_hash, image_url, post_text, fetched_at FROM schedule_cache ORDER BY fetched_at DESC LIMIT 1"
  ).first();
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
  if (!data.ok) console.log(`[TG_ERROR] ${method}`, res.status, data.description);
  return data;
}

async function tgForm(env, method, form) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) console.log(`[TG_ERROR] ${method}(form)`, res.status, data.description);
  return data;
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

async function sendText(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}

// ---------------------------------------------------------------------------
// Webhook / команди
// ---------------------------------------------------------------------------

async function setupWebhook(env, origin) {
  const hook = await tg(env, "setWebhook", {
    url: `${origin}/webhook`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "my_chat_member"],
    drop_pending_updates: true,
  });
  const cmds = await tg(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Обрати чергу" },
      { command: "queue", description: "Змінити чергу" },
      { command: "now", description: "Поточний графік моєї черги" },
      { command: "status", description: "Моя підписка" },
      { command: "stop", description: "Відписатися" },
    ],
  });
  return { ok: !!hook.ok, webhook: hook, commands: cmds, version: cropVersion(env) };
}

function isAdmin(env, chatId) {
  return env.ADMIN_CHAT_ID && String(chatId) === String(env.ADMIN_CHAT_ID);
}

async function handleUpdate(env, update) {
  await ensureSchema(env);

  if (update.callback_query) {
    return handleCallback(env, update.callback_query);
  }

  if (update.my_chat_member) {
    const st = update.my_chat_member.new_chat_member && update.my_chat_member.new_chat_member.status;
    if (st === "kicked" || st === "left") {
      await removeSubscriber(env, update.my_chat_member.chat.id);
    }
    return;
  }

  const msg = update.message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  if (!text) return;

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().replace(/@.+$/, "");

  if (cmd === "/start" || cmd === "/queue" || cmd === "/change") {
    const sub = await getSubscriber(env, chatId);
    const argQueue = normalizeQueue(args[0]);
    if (argQueue) return chooseQueue(env, chatId, argQueue);
    return sendText(
      env,
      chatId,
      sub
        ? `Ваша черга: ${sub.queue}. Оберіть іншу, якщо потрібно:`
        : "Оберіть свою чергу — я надсилатиму графік відключень лише для неї:",
      { reply_markup: queueKeyboard(sub && sub.queue) }
    );
  }

  if (cmd === "/stop") {
    await removeSubscriber(env, chatId);
    return sendText(env, chatId, "Підписку скасовано. Повернутися: /start");
  }

  if (cmd === "/status") {
    const sub = await getSubscriber(env, chatId);
    const sched = await getLatestSchedule(env);
    return sendText(
      env,
      chatId,
      (sub ? `Ваша черга: ${sub.queue}` : "Ви не підписані. Натисніть /start") +
        (sched ? `\nОстанній графік: пост №${sched.post_id}` : "")
    );
  }

  if (cmd === "/now") {
    const sub = await getSubscriber(env, chatId);
    if (!sub) return sendText(env, chatId, "Спершу оберіть чергу: /start");
    return sendCurrentTo(env, chatId, sub.queue);
  }

  if (cmd === "/version" && isAdmin(env, chatId)) {
    return sendText(env, chatId, `CROP_VERSION=${cropVersion(env)}`);
  }

  if (cmd === "/debug" && isAdmin(env, chatId)) {
    const queue = normalizeQueue(args[0]) || "3.2";
    const sched = await getLatestSchedule(env);
    if (!sched) return sendText(env, chatId, "Графіка ще немає в кеші.");
    const res = await fetchCrop(env, sched.image_url, queue, true);
    if (!res) return sendText(env, chatId, "Cropper не відповів.");
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", `debug ${queue} · v=${cropVersion(env)}`);
    form.append("document", new Blob([res], { type: "image/png" }), `debug_${queue}.png`);
    return tgForm(env, "sendDocument", form);
  }

  if (cmd === "/check" && isAdmin(env, chatId)) {
    const r = await runCheck(env, { force: args[0] === "force" });
    return sendText(env, chatId, `check: ${JSON.stringify(r)}`);
  }

  // Просто написали «3.2» або «32»
  const plain = normalizeQueue(text);
  if (plain) return chooseQueue(env, chatId, plain);

  if (msg.chat.type === "private") {
    return sendText(env, chatId, "Оберіть чергу:", { reply_markup: queueKeyboard(null) });
  }
}

async function handleCallback(env, cq) {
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
      text: `Ваша черга: ${queue}. Надсилатиму нові графіки автоматично.\nЗмінити: /queue · Відписатися: /stop`,
    });
    return sendCurrentTo(env, chatId, queue);
  }

  return tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
}

async function chooseQueue(env, chatId, queue) {
  await setSubscriber(env, chatId, queue);
  await sendText(env, chatId, `Ваша черга: ${queue}. Надсилатиму нові графіки автоматично.`);
  return sendCurrentTo(env, chatId, queue);
}

async function sendCurrentTo(env, chatId, queue) {
  let sched = await getLatestSchedule(env);
  if (!sched) {
    await runCheck(env, { noBroadcast: true });
    sched = await getLatestSchedule(env);
  }
  if (!sched) return sendText(env, chatId, "Актуального графіка поки немає — надішлю, щойно з'явиться.");
  const r = await sendQueuePhoto(env, chatId, sched, queue);
  if (r.blocked) {
    await removeSubscriber(env, chatId);
    return r;
  }
  if (!r.ok) {
    return sendText(env, chatId, "Не вдалося підготувати зображення, спробуйте /now трохи згодом.");
  }
  return r;
}

// ---------------------------------------------------------------------------
// Канал: парсинг t.me/s/<channel>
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
    20000
  );
  if (!res.ok) throw new Error(`t.me HTTP ${res.status}`);
  const html = await res.text();
  return parseChannelHtml(html);
}

function parseChannelHtml(html) {
  const posts = [];
  const parts = html.split('data-post="').slice(1);
  for (const part of parts) {
    const m = part.match(/^[^"/]+\/(\d+)"/);
    if (!m) continue;
    const id = Number(m[1]);

    const photos = [];
    const re = /tgme_widget_message_photo_wrap[^>]*?background-image:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
    let pm;
    while ((pm = re.exec(part)) !== null) {
      const u = decodeHtml(pm[1]);
      if (u.startsWith("//")) photos.push(`https:${u}`);
      else if (u.startsWith("http")) photos.push(u);
    }

    const tm = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const text = tm ? stripTags(tm[1]) : "";
    posts.push({ id, photos, text });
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

// ---------------------------------------------------------------------------
// Перевірка нового графіка + розсилка
// ---------------------------------------------------------------------------

async function acquireLock(env, name, ttlMs) {
  const now = Date.now();
  const r = await env.DB.prepare(
    `INSERT INTO state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
     WHERE CAST(state.value AS INTEGER) < ?`
  )
    .bind(`lock:${name}`, String(now), now - ttlMs)
    .run();
  return !!(r && r.meta && r.meta.changes > 0);
}

async function releaseLock(env, name) {
  await delState(env, `lock:${name}`);
}

async function runCheck(env, opts = {}) {
  await ensureSchema(env);
  if (opts.noBroadcast) return checkChannel(env, opts);

  // Не даємо двом запускам cron одночасно вести розсилку
  if (!(await acquireLock(env, "check", 5 * 60 * 1000))) {
    return { version: cropVersion(env), status: "locked" };
  }
  try {
    return await checkChannel(env, opts);
  } finally {
    await releaseLock(env, "check");
  }
}

async function checkChannel(env, opts) {
  const result = { version: cropVersion(env) };

  // 1) Продовжуємо незавершену розсилку
  const pending = await getStateJson(env, "broadcast");
  if (pending && !opts.noBroadcast) {
    result.broadcast = await continueBroadcast(env, pending);
    if (!result.broadcast.done) return result;
  }

  // 2) Шукаємо новий графік
  const posts = await fetchChannelPosts(env);
  const candidates = posts.filter((p) => isSchedulePost(env, p));
  const latest = candidates[candidates.length - 1];
  if (!latest) {
    result.status = "no_schedule_post";
    return result;
  }
  const imageUrl = latest.photos[0];

  const imgRes = await fetchWithTimeout(imageUrl, { headers: { "User-Agent": UA } }, 20000);
  if (!imgRes.ok) {
    result.status = `image_http_${imgRes.status}`;
    return result;
  }
  const hash = (await sha256Hex(await imgRes.arrayBuffer())).slice(0, 32);
  const lastKey = await getState(env, "last_schedule");
  const key = `${latest.id}:${hash}`;

  // Оновлюємо image_url у кеші (посилання CDN можуть змінюватися)
  await env.DB.prepare(
    `INSERT INTO schedule_cache (post_id, image_hash, image_url, post_text, fetched_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(post_id, image_hash) DO UPDATE SET image_url = excluded.image_url, fetched_at = excluded.fetched_at`
  )
    .bind(latest.id, hash, imageUrl, latest.text.slice(0, 1000), Date.now())
    .run();

  if (opts.noBroadcast) {
    // Запит на вимогу (/start, /now): лише оновлюємо кеш, позначку розсилки не чіпаємо
    result.status = "cached";
    result.post_id = latest.id;
    return result;
  }

  if (lastKey === key && !opts.force) {
    result.status = "unchanged";
    result.post_id = latest.id;
    return result;
  }

  await setState(env, "last_schedule", key);

  if (lastKey === null && !opts.force) {
    // Найперший запуск після деплою: запам'ятовуємо поточний графік без масової розсилки
    result.status = "initialized";
    result.post_id = latest.id;
    return result;
  }
  await env.DB.prepare("DELETE FROM schedule_cache WHERE fetched_at < ?")
    .bind(Date.now() - 7 * 24 * 3600 * 1000)
    .run();

  result.status = "new_schedule";
  result.post_id = latest.id;
  console.log(`[NEW_SCHEDULE] post=${latest.id} hash=${hash} url=${imageUrl}`);

  const job = { post_id: latest.id, image_hash: hash, image_url: imageUrl, cursor: null, sent: 0, failed: 0 };
  await setState(env, "broadcast", JSON.stringify(job));
  await warmUpCropper(env);
  result.broadcast = await continueBroadcast(env, job);
  return result;
}

async function warmUpCropper(env) {
  try {
    await fetchWithTimeout(`${cropperBase(env)}/health`, {}, 60000);
  } catch (e) {
    console.log("[CROPPER_WARMUP]", String(e));
  }
}

async function continueBroadcast(env, job) {
  const batch = Math.max(1, Math.min(200, Number(env.BATCH_SIZE) || 20));
  const sched = { post_id: job.post_id, image_hash: job.image_hash, image_url: job.image_url };

  const stmt =
    job.cursor === null
      ? env.DB.prepare("SELECT chat_id, queue FROM subscribers ORDER BY chat_id LIMIT ?").bind(batch)
      : env.DB.prepare("SELECT chat_id, queue FROM subscribers WHERE chat_id > ? ORDER BY chat_id LIMIT ?").bind(
          job.cursor,
          batch
        );
  const { results } = await stmt.all();
  const rows = results || [];

  for (const row of rows) {
    const queue = normalizeQueue(row.queue);
    if (queue) {
      const r = await sendQueuePhoto(env, row.chat_id, sched, queue);
      if (r.ok) {
        job.sent += 1;
      } else if (r.retry_after) {
        // 429 — зупиняємось, продовжимо наступним запуском з цього ж підписника
        await setState(env, "broadcast", JSON.stringify(job));
        return { done: false, sent: job.sent, failed: job.failed, rate_limited: r.retry_after };
      } else {
        job.failed += 1;
        if (r.blocked) await removeSubscriber(env, row.chat_id);
      }
    }
    job.cursor = row.chat_id;
  }

  if (rows.length < batch) {
    await delState(env, "broadcast");
    console.log(`[BROADCAST_DONE] post=${job.post_id} sent=${job.sent} failed=${job.failed}`);
    if (env.ADMIN_CHAT_ID && job.failed > 0) {
      await sendText(env, env.ADMIN_CHAT_ID, `Розсилка поста №${job.post_id}: ✅ ${job.sent}, ❌ ${job.failed}`);
    }
    return { done: true, sent: job.sent, failed: job.failed };
  }

  await setState(env, "broadcast", JSON.stringify(job));
  return { done: false, sent: job.sent, failed: job.failed };
}

// ---------------------------------------------------------------------------
// Обрізка + надсилання фото
// ---------------------------------------------------------------------------

async function fetchCrop(env, imageUrl, queue, debug = false) {
  const url = cropUrl(env, imageUrl, queue, debug);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Перша спроба може влучити в холодний старт Render — даємо до 60 с
      const res = await fetchWithTimeout(url, { headers: { "User-Agent": UA } }, attempt === 1 ? 60000 : 30000);
      const type = res.headers.get("content-type") || "";
      if (res.ok && type.startsWith("image/")) {
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 1000) return buf;
      }
      console.log(`[CROP_FETCH] queue=${queue} attempt=${attempt} status=${res.status} type=${type}`);
      if (res.status >= 400 && res.status < 500) return null;
    } catch (e) {
      console.log(`[CROP_FETCH] queue=${queue} attempt=${attempt} error=${String(e)}`);
    }
    await sleep(1500 * attempt);
  }
  return null;
}

function tgFailure(data) {
  const out = { ok: false, description: data && data.description };
  const code = data && data.error_code;
  if (code === 429) out.retry_after = (data.parameters && data.parameters.retry_after) || 5;
  if (code === 403 || /chat not found|user is deactivated|bot was blocked/i.test(out.description || "")) {
    out.blocked = true;
  }
  return out;
}

/**
 * Надсилає обрізаний круг черги. Перший раз для (графік, черга) — завантажує файл,
 * далі перевикористовує file_id (швидко і без повторних запитів до cropper).
 */
async function sendQueuePhoto(env, chatId, sched, queue) {
  const caption = `Черга ${queue}`;
  const fidKey = `fid:${cropVersion(env)}:${sched.image_hash}:${queue}`;

  const cachedFid = await getState(env, fidKey);
  if (cachedFid) {
    const data = await tg(env, "sendPhoto", { chat_id: chatId, photo: cachedFid, caption });
    if (data.ok) return { ok: true };
    const f = tgFailure(data);
    if (f.retry_after || f.blocked) return f;
    await delState(env, fidKey); // file_id протух — завантажимо заново
  }

  const buf = await fetchCrop(env, sched.image_url, queue, false);
  if (buf) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", caption);
    form.append("photo", new Blob([buf], { type: "image/jpeg" }), `queue_${queue}.jpg`);
    const data = await tgForm(env, "sendPhoto", form);
    if (data.ok) {
      const sizes = (data.result && data.result.photo) || [];
      const best = sizes[sizes.length - 1];
      if (best && best.file_id) await setState(env, fidKey, best.file_id);
      return { ok: true };
    }
    const f = tgFailure(data);
    if (f.retry_after || f.blocked) return f;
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
    if (best && best.file_id) await setState(env, fidKey, best.file_id);
    return { ok: true };
  }
  return tgFailure(data);
}
