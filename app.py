"""
poltava-cropper — автообрізка кіл графіків відключень (Полтава) для Telegram-бота.

Endpoints:
  GET/HEAD /health
  GET /crop?url=...&queue=3.2&debug=0&pad=0.06&size=0&v=<CROP_VERSION>
  GET /layout?url=...            — JSON з координатами знайдених кіл (для діагностики)
  GET /hours?url=...             — 48 півгодинних станів по кожній черзі + вікна вимкнень
  POST /render                   — власне чисте коло графіка з 48 слотів (JSON: queue, schedule_day, slots)

Алгоритм:
  1. Маска «чорнила» (не-білі або насичені пікселі) на зменшеній копії.
  2. Морфологічне закриття + пошук зв'язних компонент -> великі, майже квадратні
     за bbox компоненти = кола. Очікуємо 12 шт., розкладаємо 4 ряди x 3 колонки.
     Якщо не вийшло — fallback на фіксовану сітку FALLBACK_GRID_BOX (з пошуком кола в комірці).
  3. Межі: header_bottom (над верхнім рядом) і legend_top / max_y (під нижнім рядом,
     де легенда й таймкод «16:50 · №9»).
  4. Для цільового кола: «своя» зона = диск радіуса r*REACH ∩ комірка Вороного
     (ближче до свого центру, ніж до будь-якого сусіднього) ∩ [header_bottom, max_y).
     Дрібний шум і шматки чужого вмісту, що торкаються межі зони, відкидаються.
  5. Квадрат 1:1, центр = центр кола, білий фон, запас pad*r. Кільце ніколи не обрізається.
"""

import math
import os
import threading
import time
from collections import OrderedDict
from io import BytesIO
from pathlib import Path
from typing import List, Optional, Union
from urllib.parse import urlparse

import numpy as np
import requests
from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

app = FastAPI(title="poltava-cropper")

# ---------------------------------------------------------------------------
# Налаштування
# ---------------------------------------------------------------------------

QUEUES = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2",
          "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"]

ROWS, COLS = 4, 3

QUEUE_POS = {q: (i // COLS, i % COLS) for i, q in enumerate(QUEUES)}

# Fallback-сітка (частки ширини/висоти зображення): left, top, right, bottom
FALLBACK_GRID_BOX = (0.012, 0.000, 0.988, 0.920)

DETECT_MAX_SIDE = 520        # розмір копії для пошуку кіл
INK_MIN = 226                # піксель «темний», якщо min(R,G,B) < INK_MIN
INK_SAT = 32                 # або якщо max-min > INK_SAT (кольорові світлі сектори)
REACH = 1.30                 # базовий радіус «своєї» зони, у радіусах кола (адаптується до сусідів)
REACH_MIN, REACH_MAX = 1.12, 1.45
MIN_RING_FILL = 0.25         # мінімальна частка «чорнила» в диску кола; менше — «порожнє коло»
CORE = 1.03                  # диск кільця, який копіюється без жодної фільтрації
DEFAULT_PAD = 0.06           # запас навколо вмісту, у радіусах кола
MIN_OUT_SIDE = 720           # якщо size=0: дрібніші результати підтягуємо до цього
MAX_OUT_SIDE = 1280
MAX_DOWNLOAD = 15 * 1024 * 1024

ALLOWED_HOSTS = [h.strip().lower() for h in os.getenv(
    "ALLOWED_HOSTS",
    "telesco.pe,cdn-telegram.org,telegram-cdn.org,telegram.org,telegram.me,t.me",
).split(",") if h.strip()]

CACHE_TTL = 600
CACHE_MAX = 16

_cache_lock = threading.Lock()
_img_cache: "OrderedDict[str, tuple[float, Image.Image]]" = OrderedDict()
_layout_cache: "OrderedDict[str, tuple[float, dict]]" = OrderedDict()


def log(tag: str, msg: str) -> None:
    print(f"[{tag}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# Кеш і завантаження
# ---------------------------------------------------------------------------

def _cache_get(cache: OrderedDict, key: str):
    with _cache_lock:
        item = cache.get(key)
        if not item:
            return None
        ts, value = item
        if time.time() - ts > CACHE_TTL:
            cache.pop(key, None)
            return None
        cache.move_to_end(key)
        return value


def _cache_put(cache: OrderedDict, key: str, value) -> None:
    with _cache_lock:
        cache[key] = (time.time(), value)
        cache.move_to_end(key)
        while len(cache) > CACHE_MAX:
            cache.popitem(last=False)


def _host_allowed(url: str) -> bool:
    if "*" in ALLOWED_HOSTS:
        return True
    host = (urlparse(url).hostname or "").lower()
    return any(host == h or host.endswith("." + h) for h in ALLOWED_HOSTS)


def fetch_image(url: str) -> Image.Image:
    if not url.startswith(("https://", "http://")):
        log("CROP_ERROR", f"invalid url={url[:120]}")
        raise HTTPException(status_code=400, detail="Invalid URL")
    if not _host_allowed(url):
        host = urlparse(url).hostname
        log("CROP_ERROR", f"host not allowed host={host} allowed={','.join(ALLOWED_HOSTS)}")
        raise HTTPException(status_code=400, detail=f"Host not allowed: {host}")

    cached = _cache_get(_img_cache, url)
    if cached is not None:
        return cached

    try:
        resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    except requests.RequestException as exc:
        log("CROP_ERROR", f"fetch error url={url[:120]} err={exc}")
        raise HTTPException(status_code=502, detail=f"Fetch error: {exc}") from exc

    if resp.status_code != 200:
        log("CROP_ERROR", f"upstream http={resp.status_code} url={url[:120]}")
        raise HTTPException(status_code=502, detail=f"Upstream HTTP {resp.status_code}")
    if len(resp.content) > MAX_DOWNLOAD:
        raise HTTPException(status_code=413, detail="Image too large")

    try:
        img = Image.open(BytesIO(resp.content))
        img = ImageOps.exif_transpose(img)
        img = flatten_rgb(img)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=422, detail=f"Bad image: {exc}") from exc

    _cache_put(_img_cache, url, img)
    return img


def flatten_rgb(img: Image.Image) -> Image.Image:
    """RGB на білому фоні (прозорість -> білий)."""
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[3])
        return bg
    return img.convert("RGB")


# ---------------------------------------------------------------------------
# Маски та компоненти
# ---------------------------------------------------------------------------

def ink_mask(arr: np.ndarray) -> np.ndarray:
    mn = arr.min(axis=2).astype(np.int16)
    mx = arr.max(axis=2).astype(np.int16)
    return (mn < INK_MIN) | ((mx - mn) > INK_SAT)


def _morph(mask: np.ndarray, flt) -> np.ndarray:
    im = Image.fromarray((mask.astype(np.uint8) * 255), mode="L").filter(flt)
    return np.asarray(im) > 127


def dilate(mask: np.ndarray, k: int) -> np.ndarray:
    return _morph(mask, ImageFilter.MaxFilter(k))


def erode(mask: np.ndarray, k: int) -> np.ndarray:
    return _morph(mask, ImageFilter.MinFilter(k))


def label_components(mask: np.ndarray, keep_pixels_min: int = 0):
    """
    4-зв'язні компоненти. Повертає (labels HxW int32, список компонент).
    Компонента: dict(id, count, x0, y0, x1, y1, xs?, ys?).
    """
    h, w = mask.shape
    n = h * w
    flat = mask.ravel().tolist()
    lab = [0] * n
    comps = []
    cur = 0
    for start in np.flatnonzero(mask.ravel()).tolist():
        if lab[start]:
            continue
        cur += 1
        lab[start] = cur
        stack = [start]
        pts = []
        while stack:
            p = stack.pop()
            pts.append(p)
            x = p % w
            if x > 0:
                q = p - 1
                if flat[q] and not lab[q]:
                    lab[q] = cur
                    stack.append(q)
            if x < w - 1:
                q = p + 1
                if flat[q] and not lab[q]:
                    lab[q] = cur
                    stack.append(q)
            if p >= w:
                q = p - w
                if flat[q] and not lab[q]:
                    lab[q] = cur
                    stack.append(q)
            q = p + w
            if q < n and flat[q] and not lab[q]:
                lab[q] = cur
                stack.append(q)
        arr = np.fromiter(pts, dtype=np.int64, count=len(pts))
        ys = arr // w
        xs = arr % w
        comp = {
            "id": cur,
            "count": len(pts),
            "x0": int(xs.min()), "x1": int(xs.max()),
            "y0": int(ys.min()), "y1": int(ys.max()),
        }
        if len(pts) >= keep_pixels_min:
            comp["xs"] = xs
            comp["ys"] = ys
        comps.append(comp)
    labels = np.asarray(lab, dtype=np.int32).reshape(h, w)
    return labels, comps


# ---------------------------------------------------------------------------
# Пошук кіл
# ---------------------------------------------------------------------------

def _robust_circle(comp) -> tuple:
    """Центр і радіус за перцентилями координат (підписи-«вуса» не зсувають центр)."""
    xs, ys = comp["xs"], comp["ys"]
    x_lo, x_hi = np.percentile(xs, [0.4, 99.6])
    y_lo, y_hi = np.percentile(ys, [0.4, 99.6])
    cx = (x_lo + x_hi) / 2.0
    cy = (y_lo + y_hi) / 2.0
    r = ((x_hi - x_lo) + (y_hi - y_lo)) / 4.0 + 0.5
    return float(cx), float(cy), float(r)


def _arrange_grid(cands):
    """12 кандидатів -> ({queue: cand}, None) або (None, причина), якщо не схоже на сітку 4x3."""
    n = ROWS * COLS
    if len(cands) != n:
        return None, f"found {len(cands)} circles, need {n}"
    r_mean = float(np.mean([c["r"] for c in cands]))
    by_y = sorted(cands, key=lambda c: c["cy"])
    rows = [sorted(by_y[i * COLS:(i + 1) * COLS], key=lambda c: c["cx"]) for i in range(ROWS)]

    row_means = []
    for ri, row in enumerate(rows):
        ys = [c["cy"] for c in row]
        if max(ys) - min(ys) > 0.6 * r_mean:
            return None, f"row {ri + 1} not aligned (dy={max(ys) - min(ys):.0f}px)"
        row_means.append(sum(ys) / len(ys))
    for ri, (a, b) in enumerate(zip(row_means, row_means[1:])):
        if b - a < 1.2 * r_mean:
            return None, f"rows {ri + 1}-{ri + 2} too close ({b - a:.0f}px)"
    for col in range(COLS):
        xs = [rows[r][col]["cx"] for r in range(ROWS)]
        if max(xs) - min(xs) > 0.6 * r_mean:
            return None, f"column {col + 1} not aligned (dx={max(xs) - min(xs):.0f}px)"

    out = {}
    for ri, row in enumerate(rows):
        for ci, c in enumerate(row):
            out[QUEUES[ri * COLS + ci]] = c
    return out, None


def _fallback_grid(W, H, cands, scale):
    """Фіксована сітка + пошук найбільшого кола всередині кожної комірки."""
    gx1, gy1, gx2, gy2 = FALLBACK_GRID_BOX
    left, right = W * gx1, W * gx2
    top, bottom = H * gy1, H * gy2
    cw = (right - left) / COLS
    ch = (bottom - top) / ROWS
    out = {}
    for q in QUEUES:
        row, col = QUEUE_POS[q]
        x0, x1 = left + col * cw, left + (col + 1) * cw
        y0, y1 = top + row * ch, top + (row + 1) * ch
        best = None
        for c in cands:
            if x0 <= c["cx"] < x1 and y0 <= c["cy"] < y1 and c["r"] >= 0.18 * min(cw, ch):
                if best is None or c["count"] > best["count"]:
                    best = c
        if best is not None:
            out[q] = dict(best, method="cell")
        else:
            out[q] = {"cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2,
                      "r": 0.40 * min(cw, ch), "method": "geom"}
    return out


def _find_gap(profile: np.ndarray, start: int, direction: int, gap_min: int) -> int:
    """
    Від start іде в напрямку direction (+1 вниз / -1 вгору) і шукає першу смугу
    порожніх рядків довжиною >= gap_min. Повертає індекс першого порожнього рядка
    цієї смуги (межу «свого» вмісту) або край зображення.
    """
    n = len(profile)
    y = start
    run_start = None
    run = 0
    while 0 <= y < n:
        if profile[y] == 0:
            if run == 0:
                run_start = y
            run += 1
            if run >= gap_min:
                return run_start
        else:
            run = 0
        y += direction
    return n if direction > 0 else -1


def _circle_candidates(mask, sw, sh, scale, grow=0):
    _, comps = label_components(mask, keep_pixels_min=120)
    min_side = 0.06 * min(sw, sh)
    cands = []
    for c in comps:
        bw = c["x1"] - c["x0"] + 1 + 2 * grow
        bh = c["y1"] - c["y0"] + 1 + 2 * grow
        if "xs" not in c or bw < min_side or bh < min_side:
            continue
        aspect = bw / float(bh)
        if not (0.72 <= aspect <= 1.38):
            continue
        if c["count"] < 0.12 * bw * bh:
            continue
        cx, cy, r = _robust_circle(c)
        r += grow
        cands.append({
            "cx": (cx + 0.5) / scale - 0.5,
            "cy": (cy + 0.5) / scale - 0.5,
            "r": r / scale,
            "count": c["count"],
        })
    cands.sort(key=lambda c: c["r"], reverse=True)
    return cands


def _pick_twelve(cands):
    n = ROWS * COLS
    if len(cands) < n:
        return cands
    ref = float(np.median([c["r"] for c in cands[:n]]))
    return [c for c in cands if 0.72 * ref <= c["r"] <= 1.35 * ref][:n]


def detect_layout(img: Image.Image) -> dict:
    W, H = img.size
    scale = min(1.0, DETECT_MAX_SIDE / float(max(W, H)))
    if scale < 1.0:
        small = img.resize((max(1, round(W * scale)), max(1, round(H * scale))), Image.BILINEAR)
    else:
        small = img
    sw, sh = small.size
    arr = np.asarray(small)
    ink = ink_mask(arr)

    # Відкриття прибирає тонкий текст (підписи годин, легенда), залишаючи товсті
    # заливки секторів; закриття потім зшиває сектори через білі розділювачі.
    k = 5 if max(sw, sh) >= 300 else 3
    solid = dilate(erode(ink, k), k)
    closed = erode(dilate(solid, k), k)

    # Якщо сусідні кола злиплися через підписи в проміжку, додатково еродуємо:
    # «містки» тонші за кільце зникають, ядра кіл лишаються. Радіус повертаємо назад.
    circles = None
    cands = []
    cands0 = []
    extra_used = 0
    attempts = []
    for extra in (0, 5, 9, 13, 17):
        mask = erode(closed, extra) if extra else closed
        cands = _circle_candidates(mask, sw, sh, scale, grow=(extra // 2))
        if extra == 0:
            cands0 = cands
        picked = _pick_twelve(cands)
        circles, reason = _arrange_grid(picked)
        attempts.append({"erosion": extra, "candidates": len(cands), "picked": len(picked), "reason": reason})
        if circles is not None:
            extra_used = extra
            break

    method = "detected" if extra_used == 0 else f"detected_e{extra_used}"
    fallback_reason = None
    if circles is None:
        method = "fallback"
        fallback_reason = attempts[0]["reason"]
        cands = cands0
        circles = _fallback_grid(W, H, cands, scale)
    else:
        circles = {q: dict(c, method=method) for q, c in circles.items()}

    # Адаптивний радіус «своєї» зони: не далі, ніж кільце найближчого сусіда
    for q, c in circles.items():
        gap_k = min(
            (math.hypot(o["cx"] - c["cx"], o["cy"] - c["cy"]) - o["r"] * CORE) / c["r"]
            for oq, o in circles.items() if oq != q
        )
        c["reach_k"] = float(min(REACH_MAX, max(REACH_MIN, gap_k - 0.03)))

    # Межі зверху (заголовок) і знизу (легенда / таймкод)
    r_mean = float(np.mean([c["r"] for c in circles.values()]))
    gx0 = min(c["cx"] - c["r"] for c in circles.values())
    gx1 = max(c["cx"] + c["r"] for c in circles.values())
    sx0 = max(0, int(math.floor(gx0 * scale)))
    sx1 = min(sw, int(math.ceil(gx1 * scale)) + 1)
    profile = (ink[:, sx0:sx1].sum(axis=1) >= 2).astype(np.int32)
    gap_min = max(3, int(round(0.16 * r_mean * scale)))

    bottom_row = [circles[q] for q in QUEUES[(ROWS - 1) * COLS:]]
    top_row = [circles[q] for q in QUEUES[:COLS]]
    ring_bottom = max(c["cy"] + c["r"] for c in bottom_row)
    ring_top = min(c["cy"] - c["r"] for c in top_row)

    sb = min(sh - 1, int(math.ceil(ring_bottom * scale)) + 1)
    st = max(0, int(math.floor(ring_top * scale)) - 1)
    legend_s = _find_gap(profile, sb, +1, gap_min)
    header_s = _find_gap(profile, st, -1, gap_min)

    # Межу ставимо посередині порожньої смуги, щоб не зачепити край своїх підписів
    half_gap = gap_min / 2.0
    legend_top = H if legend_s >= sh else max(ring_bottom + 1, (legend_s + half_gap) / scale)
    header_bottom = 0.0 if header_s < 0 else min(ring_top - 1, (header_s + 1 - half_gap) / scale)

    ok = method.startswith("detected")
    found = sum(1 for c in circles.values() if c.get("method") != "geom")
    layout = {
        "ok": ok,
        "size": [W, H],
        "method": method,
        "candidates": len(cands),
        "found_circles": ROWS * COLS if ok else found,
        "fallback_reason": fallback_reason,
        "attempts": attempts,
        "r_mean": round(r_mean, 1),
        "legend_top": float(legend_top),
        "header_bottom": float(max(0.0, header_bottom)),
        "legend": {
            "found": legend_s < sh,
            "top_px": round(float(legend_top), 1),
            "gap_min_px": round(gap_min / scale, 1),
            "ring_bottom_px": round(float(ring_bottom), 1),
        },
        "header": {"found": header_s >= 0, "bottom_px": round(float(max(0.0, header_bottom)), 1)},
        "circles": {q: {"cx": round(float(c["cx"]), 1), "cy": round(float(c["cy"]), 1),
                        "r": round(float(c["r"]), 1), "reach_k": round(c["reach_k"], 3),
                        "method": c.get("method", method)} for q, c in circles.items()},
    }
    log("CROP_LAYOUT", f"img={W}x{H} method={method} ok={ok} found={layout['found_circles']} "
                       f"cands={len(cands)} r_mean={r_mean:.1f} reason={fallback_reason} "
                       f"header_bottom={layout['header_bottom']:.0f} legend_top={legend_top:.0f}")
    return layout


def get_layout(url: str, img: Image.Image) -> dict:
    cached = _cache_get(_layout_cache, url)
    if cached is not None:
        return cached
    layout = detect_layout(img)
    _cache_put(_layout_cache, url, layout)
    return layout


# ---------------------------------------------------------------------------
# Обрізка одного кола
# ---------------------------------------------------------------------------

def center_circle_crop(img: Image.Image, layout: dict, queue: str,
                       pad_ratio: float = DEFAULT_PAD, debug: bool = False) -> Image.Image:
    W, H = img.size
    c = layout["circles"][queue]
    cx, cy, r = c["cx"], c["cy"], c["r"]
    row, col = QUEUE_POS[queue]
    reach = r * float(c.get("reach_k", REACH))
    max_y = layout["legend_top"]
    min_y = layout["header_bottom"]

    log("CROP_CELL", f"queue={queue} row={row} col={col} method={c['method']} "
                     f"cx={cx:.1f} cy={cy:.1f} r={r:.1f} img={W}x{H}")

    # Вікно навколо кола
    x0 = max(0, int(math.floor(cx - reach)))
    y0 = max(0, int(math.floor(cy - reach)))
    x1 = min(W, int(math.ceil(cx + reach)) + 1)
    y1 = min(H, int(math.ceil(cy + reach)) + 1)
    win = np.asarray(img.crop((x0, y0, x1, y1))).copy()
    hh, ww = win.shape[:2]

    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    dx = xx - cx
    dy = yy - cy
    d2 = dx * dx + dy * dy

    # «Своя» зона: диск REACH ∩ між заголовком і легендою (max_y)
    own = (d2 <= reach * reach) & (yy < max_y) & (yy >= min_y)
    core = (d2 <= (r * CORE) ** 2) & own
    ink = ink_mask(win)
    own_ink = ink & own

    # Сусіди, чиї підписи можуть потрапити у вікно
    neighbors = []
    for q, o in layout["circles"].items():
        if q == queue:
            continue
        dist = math.hypot(o["cx"] - cx, o["cy"] - cy)
        if dist <= 2.0 * reach + o["r"]:
            neighbors.append((o["cx"], o["cy"], o["r"], math.atan2(o["cy"] - cy, o["cx"] - cx)))

    # Компоненти на 2x-пулінгу (швидше), щоб відкинути шум і чужі шматки
    f = 2 if max(hh, ww) > 360 else 1
    ph, pw = hh // f, ww // f
    pooled = own_ink[:ph * f, :pw * f].reshape(ph, f, pw, f).any(axis=(1, 3))
    own_p = own[:ph * f, :pw * f].reshape(ph, f, pw, f).all(axis=(1, 3))
    core_p = core[:ph * f, :pw * f].reshape(ph, f, pw, f).any(axis=(1, 3))
    boundary_p = ~erode(own_p, 3)

    labels, comps = label_components(pooled, keep_pixels_min=1)
    min_area = max(4, int((0.022 * r / f) ** 2))
    core_hit = np.bincount(labels[core_p].ravel(), minlength=len(comps) + 1)
    edge_hit = np.bincount(labels[boundary_p].ravel(), minlength=len(comps) + 1)

    # Центроїди компонент у координатах зображення
    for comp in comps:
        comp["gx"] = float(comp["xs"].mean()) * f + (f - 1) / 2.0 + x0
        comp["gy"] = float(comp["ys"].mean()) * f + (f - 1) / 2.0 + y0
        comp["d"] = math.hypot(comp["gx"] - cx, comp["gy"] - cy)
        comp["ang"] = math.atan2(comp["gy"] - cy, comp["gx"] - cx)

    def _ang_diff(a, b):
        return abs((a - b + math.pi) % (2 * math.pi) - math.pi)

    # Радіус кільця підписів (у частках r) — за «безпечними» напрямками без сусідів
    safe = [c["d"] / r for c in comps
            if not core_hit[c["id"]] and not edge_hit[c["id"]] and c["count"] >= min_area
            and r * CORE < c["d"] <= reach
            and all(_ang_diff(c["ang"], n[3]) > math.radians(30) for n in neighbors)]
    label_k = float(np.median(safe)) if len(safe) >= 3 else 1.13

    keep_ids = []
    dropped_px = 0
    dropped = 0
    foreign = 0
    for comp in comps:
        cid = comp["id"]
        if core_hit[cid] > 0:
            keep_ids.append(cid)
            continue
        if comp["count"] < min_area or edge_hit[cid] > 0:
            dropped += 1
            dropped_px += comp["count"]
            continue
        # Чий це підпис: того кола, на чиєму кільці підписів він лежить
        own_err = abs(comp["d"] / r - label_k)
        is_foreign = False
        for ncx, ncy, nr, _ in neighbors:
            nd = math.hypot(comp["gx"] - ncx, comp["gy"] - ncy)
            if nd <= nr * CORE:
                is_foreign = True  # лежить у чужому кільці
                break
            if abs(nd / nr - label_k) < own_err * 0.85:
                is_foreign = True
                break
        if is_foreign:
            foreign += 1
            dropped += 1
            dropped_px += comp["count"]
            continue
        keep_ids.append(cid)

    keep_p = np.isin(labels, np.asarray(keep_ids, dtype=np.int32)) if keep_ids else np.zeros_like(pooled)
    keep = np.zeros((hh, ww), dtype=bool)
    keep[:ph * f, :pw * f] = np.repeat(np.repeat(keep_p, f, axis=0), f, axis=1)
    keep &= own_ink
    keep = dilate(keep, 3) & own      # зберігаємо згладжені краї символів
    keep |= core

    # Розмір квадрата: весь збережений вміст + запас, кільце завжди повністю
    ys_k, xs_k = np.nonzero(keep & (ink | core))
    if len(xs_k):
        need = float(max(np.abs(xs_k + x0 - cx).max(), np.abs(ys_k + y0 - cy).max())) + 1.0
    else:
        need = r
    half = max(need, r * CORE) + r * pad_ratio
    half = min(half, reach + r * pad_ratio)

    side = int(round(2 * half))
    ox = int(round(cx - side / 2.0))
    oy = int(round(cy - side / 2.0))

    clean = np.where(keep[..., None], win, 255).astype(np.uint8)
    near_white = clean.min(axis=2) >= 244
    clean[near_white] = 255

    canvas = np.full((side, side, 3), 255, dtype=np.uint8)
    sx0, sy0 = max(x0, ox), max(y0, oy)
    sx1, sy1 = min(x1, ox + side), min(y1, oy + side)
    if sx1 > sx0 and sy1 > sy0:
        canvas[sy0 - oy:sy1 - oy, sx0 - ox:sx1 - ox] = clean[sy0 - y0:sy1 - y0, sx0 - x0:sx1 - x0]

    core_px = int(core.sum())
    ring_fill = float((ink & core).sum()) / core_px if core_px else 0.0
    stats = {"ring_fill": round(ring_fill, 3), "box": [ox, oy, ox + side, oy + side], "side": side,
             "reach_k": round(reach / r, 3)}

    log("CROP_DEBUG", f"queue={queue} ring_fill={ring_fill:.2f} reach_k={reach / r:.2f} max_y={max_y:.0f} min_y={min_y:.0f} r={r:.1f} "
                      f"half={half:.1f} box=({ox},{oy},{ox + side},{oy + side}) side={side} "
                      f"kept={len(keep_ids)} dropped={dropped} foreign={foreign} label_k={label_k:.3f} "
                      f"dropped_px={dropped_px * f * f}")

    if debug:
        return render_debug(img, layout, queue, (ox, oy, ox + side, oy + side),
                            (x0, y0), own_ink & ~keep, stats), stats

    return Image.fromarray(canvas, mode="RGB"), stats


def render_debug(img, layout, queue, box, win_origin, removed_mask, stats=None) -> Image.Image:
    c = layout["circles"][queue]
    cx, cy, r = c["cx"], c["cy"], c["r"]
    W, H = img.size
    m = r * 1.75
    vx0, vy0 = max(0, int(cx - m)), max(0, int(cy - m))
    vx1, vy1 = min(W, int(cx + m)), min(H, int(cy + m))
    view = img.crop((vx0, vy0, vx1, vy1)).convert("RGBA")

    # Підсвічуємо відкинуті пікселі (чужі/шум) червоним
    wx0, wy0 = win_origin
    tint = np.zeros((view.size[1], view.size[0], 4), dtype=np.uint8)
    ys, xs = np.nonzero(removed_mask)
    ys = ys + wy0 - vy0
    xs = xs + wx0 - vx0
    ok = (ys >= 0) & (ys < tint.shape[0]) & (xs >= 0) & (xs < tint.shape[1])
    tint[ys[ok], xs[ok]] = (255, 0, 0, 140)
    view = Image.alpha_composite(view, Image.fromarray(tint, mode="RGBA"))

    d = ImageDraw.Draw(view)
    lw = max(2, int(r / 90))

    def P(x, y):
        return (x - vx0, y - vy0)

    # max_y (легенда) — червона, header — помаранчева
    ly = layout["legend_top"]
    if vy0 <= ly <= vy1:
        d.line([P(vx0, ly), P(vx1, ly)], fill=(230, 0, 0, 255), width=lw)
        d.text(P(vx0 + 4, ly - 14), f"max_y={ly:.0f}", fill=(230, 0, 0, 255))
    hy = layout["header_bottom"]
    if vy0 <= hy <= vy1 and hy > 0:
        d.line([P(vx0, hy), P(vx1, hy)], fill=(255, 140, 0, 255), width=lw)
        d.text(P(vx0 + 4, hy + 2), f"min_y={hy:.0f}", fill=(255, 140, 0, 255))

    # радіус кільця — зелений, межа зони REACH — сірий
    d.ellipse([P(cx - r, cy - r), P(cx + r, cy + r)], outline=(0, 170, 0, 255), width=lw)
    rr = r * float(c.get("reach_k", REACH))
    d.ellipse([P(cx - rr, cy - rr), P(cx + rr, cy + rr)], outline=(140, 140, 140, 255), width=1)
    d.line([P(cx, cy), P(cx + r, cy)], fill=(0, 170, 0, 255), width=lw)
    d.text(P(cx + r * 0.3, cy + 4), f"r={r:.0f}", fill=(0, 120, 0, 255))

    # бокс — синій, центр — пурпуровий хрест
    bx0, by0, bx1, by1 = box
    d.rectangle([P(bx0, by0), P(bx1 - 1, by1 - 1)], outline=(0, 80, 255, 255), width=lw)
    k = r * 0.08
    d.line([P(cx - k, cy), P(cx + k, cy)], fill=(200, 0, 200, 255), width=lw)
    d.line([P(cx, cy - k), P(cx, cy + k)], fill=(200, 0, 200, 255), width=lw)

    # сусідні центри
    for q, o in layout["circles"].items():
        if q != queue and vx0 <= o["cx"] <= vx1 and vy0 <= o["cy"] <= vy1:
            d.ellipse([P(o["cx"] - 4, o["cy"] - 4), P(o["cx"] + 4, o["cy"] + 4)], fill=(255, 0, 0, 255))

    d.text((6, 6), f"queue={queue} {c['method']} c=({cx:.0f},{cy:.0f}) r={r:.0f} "
                   f"box={bx1 - bx0}px layout={layout['method']}", fill=(0, 0, 0, 255))
    fill = (stats or {}).get("ring_fill")
    d.text((6, 20), f"found={layout.get('found_circles')} fill={fill} reach_k={c.get('reach_k')} "
                    f"reason={layout.get('fallback_reason')}", fill=(200, 0, 0, 255) if not layout.get("ok") else (0, 0, 0, 255))
    return view.convert("RGB")


# ---------------------------------------------------------------------------
# /hours: читання секторів (окремо від рендеру /crop)
# ---------------------------------------------------------------------------
#
# Макет «Полтаваобленерго» (відкалібровано на пості 38170, 23.12.2026):
#   • кожне коло — спіраль на 24 год у 2 оберти: 0:00 вгорі ближче до центру,
#     за годинниковою стрілкою, 1 год = 30°, 23:00–24:00 — зовнішній «язичок» угорі;
#   • радіус середини смуги = (SPIRAL_A + SPIRAL_S * θ/360°) * R, R — зовнішній радіус кола;
#   • кольори: зелений — світло є, рожевий — світла немає, жовтий — перемикання (до 30 хв),
#     штриховка — зміни (суміш кольорів; рожевий має пріоритет).
# Перевірка на 38170: суми слотів збіглися з підсумками на картці для 11 з 12 черг.

SPIRAL_A = 0.56
SPIRAL_S = 0.20
SPIRAL_HW = 0.04          # півширина смуги вибірки, у R
SLOT_P_MIN = 0.35         # частка рожевого, з якої слот = «немає світла»
SLOT_Y_MIN = 0.35         # частка жовтого, з якої слот = «перемикання»


def _hour_classes(arr: np.ndarray) -> np.ndarray:
    """Клас кожного пікселя: 0 — інше, 1 — зелений, 2 — рожевий, 3 — жовтий."""
    a = arr.astype(np.int16)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    mx = a.max(axis=2)
    mn = a.min(axis=2)
    neutral = (mn > 225) | ((mx - mn) < 35)
    green = ~neutral & (g > r + 15) & (g > b + 15)
    yellow = ~neutral & ~green & (r > 180) & (g > 170) & (b < 150) & (np.abs(r - g) < 45)
    pink = ~neutral & ~green & ~yellow & (r > g + 25) & (b >= g - 10)
    out = np.zeros(r.shape, dtype=np.uint8)
    out[green] = 1
    out[pink] = 2
    out[yellow] = 3
    return out


def _refine_circle(cls: np.ndarray, cx: float, cy: float, r: float):
    """Центр і R за лівим/правим/нижнім краєм (верхній «язичок» 23:00 зсуває bbox)."""
    H, W = cls.shape
    col = cls > 0
    y0, y1 = max(0, int(cy - 0.3 * r)), min(H, int(cy + 0.3 * r) + 1)
    x0, x1 = max(0, int(cx - 1.12 * r)), min(W, int(cx + 1.12 * r) + 1)
    band = col[y0:y1, x0:x1]
    xs = np.nonzero(band.any(axis=0))[0]
    bx0, bx1 = max(0, int(cx - 0.3 * r)), min(W, int(cx + 0.3 * r) + 1)
    by1 = min(H, int(cy + 1.12 * r) + 1)
    vband = col[int(cy):by1, bx0:bx1]
    ys = np.nonzero(vband.any(axis=1))[0]
    if len(xs) < 2 or len(ys) < 1:
        return cx, cy, r
    left, right = x0 + xs[0], x0 + xs[-1]
    bottom = int(cy) + ys[-1]
    R = (right - left + 1) / 2.0
    if not (0.8 * r <= R <= 1.25 * r):
        return cx, cy, r
    return (left + right) / 2.0, bottom + 0.5 - R, R


def _read_slots(cls: np.ndarray, cx: float, cy: float, R: float):
    H, W = cls.shape
    fs = np.arange(0.15, 0.851, 0.1)
    drs = np.arange(-SPIRAL_HW, SPIRAL_HW + 1e-9, 0.02)
    slots, conf = [], []
    for k in range(48):
        th = (k + fs) * 15.0                                  # градуси від 0:00
        rc = (SPIRAL_A + SPIRAL_S * th / 360.0) * R
        rr = rc[:, None] + drs[None, :] * R
        t = np.radians(th)[:, None]
        x = np.rint(cx + rr * np.sin(t)).astype(int).ravel()
        y = np.rint(cy - rr * np.cos(t)).astype(int).ravel()
        ok = (x >= 0) & (y >= 0) & (x < W) & (y < H)
        v = cls[y[ok], x[ok]]
        n_g, n_p, n_y = int((v == 1).sum()), int((v == 2).sum()), int((v == 3).sum())
        tot = n_g + n_p + n_y
        if tot == 0:
            slots.append("?")
            conf.append(0.0)
            continue
        fp, fy = n_p / tot, n_y / tot
        st = "p" if fp >= SLOT_P_MIN else "y" if fy >= SLOT_Y_MIN else "g"
        slots.append(st)
        conf.append(round(max(fp, fy, n_g / tot) if st != "g" else n_g / tot, 2))
    return "".join(slots), conf


def _hhmm(slot: int) -> str:
    return f"{slot // 2:02d}:{(slot % 2) * 30:02d}"


def _windows(slots: str):
    """
    Вікна без світла. start — початок першого не-зеленого слоту перед рожевими
    (жовте «перемикання» перед вимкненням теж рахуємо), end — кінець останнього рожевого
    (жовте після нього = світло може повернутись упродовж цих 30 хв).
    """
    out = []
    i = 0
    while i < 48:
        if slots[i] != "p":
            i += 1
            continue
        j = i
        while j < 48 and slots[j] == "p":
            j += 1
        start = i - 1 if i > 0 and slots[i - 1] == "y" else i
        out.append({
            "start": _hhmm(start), "end": "24:00" if j == 48 else _hhmm(j),
            "start_slot": start, "end_slot": j,
            "lead_switch": start != i, "tail_switch": j < 48 and slots[j] == "y",
        })
        i = j
    return out


def read_hours(img: Image.Image, layout: dict) -> dict:
    arr = np.asarray(img)
    cls = _hour_classes(arr)
    queues = {}
    unknown_total = 0
    for q in QUEUES:
        c = layout["circles"][q]
        cx, cy, R = _refine_circle(cls, c["cx"], c["cy"], c["r"])
        slots, conf = _read_slots(cls, cx, cy, R)
        unknown_total += slots.count("?")
        queues[q] = {
            "slots": slots,
            "off_h": slots.count("p") / 2, "switch_h": slots.count("y") / 2, "on_h": slots.count("g") / 2,
            "windows": _windows(slots),
            "low_conf_slots": [_hhmm(k) for k, v in enumerate(conf) if 0 < v < 0.6],
            "center": [round(cx, 1), round(cy, 1)], "R": round(R, 1),
        }
    ok = unknown_total == 0
    return {"ok": ok, "unknown_slots": unknown_total, "slot_minutes": 30, "queues": queues,
            "model": {"spiral_a": SPIRAL_A, "spiral_s": SPIRAL_S}}


# ---------------------------------------------------------------------------
# /render: власне чисте 24-годинне коло (окремо від /crop і /hours)
# ---------------------------------------------------------------------------

RENDER_VERSION = "2026-12-24.1"
FONT_DIR = Path(__file__).resolve().parent / "fonts"
_font_cache: dict = {}

PALETTE = {
    "g": (16, 185, 129),     # смарагдовий — світло є
    "p": (239, 83, 80),      # кораловий — світла немає
    "y": (245, 180, 0),      # жовтий — можливе перемикання
    "?": (209, 213, 219),    # невідомо
}
INK = (17, 24, 39)
MUTED = (107, 114, 128)
LIGHT = (156, 163, 175)


def _font(size: int, bold: bool = False):
    key = (size, bold)
    if key in _font_cache:
        return _font_cache[key]
    names = ["DejaVuSans-Bold.ttf", "DejaVuSans.ttf"] if bold else ["DejaVuSans.ttf"]
    dirs = [FONT_DIR, Path("/usr/share/fonts/truetype/dejavu"), Path("/usr/share/fonts/dejavu")]
    font = None
    for d in dirs:
        for n in names:
            f = d / n
            if f.exists():
                font = ImageFont.truetype(str(f), size)
                break
        if font:
            break
    if font is None:
        log("RENDER", f"WARNING: DejaVu font not found in {FONT_DIR}, using Pillow default (no Cyrillic)")
        font = ImageFont.load_default(size)
    _font_cache[key] = font
    return font


def normalize_slots(slots: Union[str, List[str]]) -> str:
    """48 значень: рядок 'gpy?' як у /hours або список on/off/maybe/switch."""
    mapping = {
        "g": "g", "on": "g", "1": "g", "light": "g",
        "p": "p", "off": "p", "0": "p", "none": "p",
        "y": "y", "maybe": "y", "switch": "y",
        "?": "?", "unknown": "?",
    }
    items = list(slots) if isinstance(slots, str) else [str(x).strip().lower() for x in slots]
    if len(items) != 48:
        raise HTTPException(status_code=400, detail=f"slots must have 48 values, got {len(items)}")
    out = []
    for x in items:
        v = mapping.get(str(x).strip().lower())
        if v is None:
            raise HTTPException(status_code=400, detail=f"bad slot value '{x}' (use on/off/maybe/switch or g/p/y)")
        out.append(v)
    return "".join(out)


def _fmt_h(x: float) -> str:
    return (f"{x:.1f}".rstrip("0").rstrip(".")).replace(".", ",")


def render_schedule(queue: str, schedule_day: str, slots: str, year: Optional[int] = None,
                    size: int = 1024) -> Image.Image:
    SS = 2                                   # суперсемплінг для антиаліасингу
    W = H = size * SS
    k = W / 1024.0                           # усі розміри задані для 1024 px
    img = Image.new("RGB", (W, H), (255, 255, 255))
    d = ImageDraw.Draw(img)
    cx, cy = W / 2, 455 * k

    rings = [  # (перший слот, внутрішній радіус, зовнішній радіус)
        (0, 228 * k, 304 * k),               # 00:00–11:30
        (24, 314 * k, 392 * k),              # 12:00–23:30
    ]
    for first, r0, r1 in rings:
        # Pillow малює товщину arc всередину від контуру: контур = зовнішній радіус
        width = int(round(r1 - r0))
        box = [cx - r1, cy - r1, cx + r1, cy + r1]
        for i in range(24):
            st = slots[first + i]
            a0 = -90 + i * 15
            d.arc(box, start=a0, end=a0 + 15.2, fill=PALETTE[st], width=width)
        # білі розділювачі: години — товсті, півгодини — тонкі
        for i in range(24):
            ang = math.radians(i * 15)
            w_line = max(1, int((4 if i % 2 == 0 else 1.6) * k))
            x0, y0 = cx + (r0 - 1) * math.sin(ang), cy - (r0 - 1) * math.cos(ang)
            x1, y1 = cx + (r1 + 1) * math.sin(ang), cy - (r1 + 1) * math.cos(ang)
            d.line([(x0, y0), (x1, y1)], fill=(255, 255, 255), width=w_line)

    # підписи годин: 0–11 всередині внутрішнього кільця, 12–23 зовні зовнішнього
    f_lab = _font(int(24 * k), bold=True)
    for h in range(24):
        ang = math.radians((h % 12) * 30)
        rl = (207 if h < 12 else 423) * k
        d.text((cx + rl * math.sin(ang), cy - rl * math.cos(ang)), str(h), font=f_lab,
               fill=(55, 65, 81), anchor="mm")

    # центр
    on_h, off_h, sw_h = slots.count("g") / 2, slots.count("p") / 2, slots.count("y") / 2
    yr = year or time.gmtime().tm_year
    d.text((cx, cy - 78 * k), f"Черга {queue}", font=_font(int(50 * k), True), fill=INK, anchor="mm")
    d.text((cx, cy - 26 * k), f"{schedule_day}.{yr}", font=_font(int(30 * k)), fill=MUTED, anchor="mm")
    d.text((cx, cy + 22 * k), f"+{_fmt_h(on_h)} год зі світлом", font=_font(int(25 * k), True),
           fill=PALETTE["g"], anchor="mm")
    d.text((cx, cy + 58 * k), f"−{_fmt_h(off_h)} год без світла", font=_font(int(25 * k), True),
           fill=PALETTE["p"], anchor="mm")
    if sw_h:
        d.text((cx, cy + 92 * k), f"~{_fmt_h(sw_h)} год перемикання", font=_font(int(20 * k)),
               fill=(180, 130, 0), anchor="mm")

    # легенда
    f_leg = _font(int(24 * k))
    items = [("g", "світло є"), ("p", "світла немає"), ("y", "можливе перемикання")]
    sw = 26 * k
    gap = 34 * k
    widths = [sw + 10 * k + d.textlength(t, font=f_leg) for _, t in items]
    total = sum(widths) + gap * (len(items) - 1)
    x = (W - total) / 2
    ly = 912 * k
    for (key, txt), wdt in zip(items, widths):
        d.rounded_rectangle([x, ly - sw / 2, x + sw, ly + sw / 2], radius=6 * k, fill=PALETTE[key])
        d.text((x + sw + 10 * k, ly), txt, font=f_leg, fill=(55, 65, 81), anchor="lm")
        x += wdt + gap
    d.text((W / 2, 975 * k), "Джерело даних: @poltava_tvoya · АТ «Полтаваобленерго»",
           font=_font(int(20 * k)), fill=LIGHT, anchor="mm")

    return img.resize((size, size), Image.LANCZOS)


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

def normalize_queue(queue: str) -> str:
    q = (queue or "").strip().replace(",", ".").replace(" ", "")
    if q.isdigit() and len(q) == 2:
        q = f"{q[0]}.{q[1]}"
    if q not in QUEUE_POS:
        raise HTTPException(status_code=400, detail=f"Unknown queue '{queue}', expected one of {QUEUES}")
    return q


@app.api_route("/", methods=["GET", "HEAD"])
@app.api_route("/health", methods=["GET", "HEAD"])
def health():
    return {"ok": True, "service": "poltava-cropper"}


NO_STORE = {"Cache-Control": "no-store"}


@app.exception_handler(HTTPException)
def http_error(request, exc: HTTPException):
    # помилки ніколи не кешуються (ні Cloudflare перед Render, ні воркером)
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code,
                        headers={**NO_STORE, **(exc.headers or {})})


@app.get("/layout")
def layout_info(url: str = Query(...)):
    img = fetch_image(url)
    lay = get_layout(url, img)
    summary = {k: lay[k] for k in ("ok", "method", "found_circles", "fallback_reason", "legend", "header",
                                   "r_mean", "candidates", "size")}
    return JSONResponse({**summary, "attempts": lay["attempts"], "circles": lay["circles"],
                         "legend_top": lay["legend_top"], "header_bottom": lay["header_bottom"]},
                        headers=NO_STORE)


@app.post("/render")
def render_endpoint(payload: dict = Body(...)):
    t0 = time.time()
    q = normalize_queue(str(payload.get("queue", "")))
    day = str(payload.get("schedule_day", "")).strip()
    if not (len(day) == 5 and day[2] == "." and day.replace(".", "").isdigit()):
        raise HTTPException(status_code=400, detail="schedule_day must be 'DD.MM'")
    slots = normalize_slots(payload.get("slots", ""))
    year = payload.get("year")
    try:
        year = int(year) if year else None
    except (TypeError, ValueError):
        year = None
    size = int(payload.get("size") or 1024)
    size = max(512, min(2048, size))
    img = render_schedule(q, day, slots, year=year, size=size)
    out = BytesIO()
    img.save(out, format="PNG")
    log("RENDER", f"queue={q} day={day} size={size} bytes={out.tell()} ms={int((time.time() - t0) * 1000)}")
    return Response(content=out.getvalue(), media_type="image/png",
                    headers={"Cache-Control": "no-store", "X-Render-Version": RENDER_VERSION})


@app.get("/hours")
def hours_info(url: str = Query(...), v: str = Query(""), h: str = Query("")):
    t0 = time.time()
    img = fetch_image(url)
    layout = get_layout(url, img)
    if not layout["ok"]:
        log("CROP_ERROR", f"hours layout_mismatch reason={layout['fallback_reason']}")
        raise HTTPException(status_code=422, detail={
            "error": "layout_mismatch", "method": layout["method"],
            "found_circles": layout["found_circles"], "reason": layout["fallback_reason"],
        }, headers={"X-Layout-Method": layout["method"]})
    res = read_hours(img, layout)
    log("CROP_HOURS", f"ok={res['ok']} unknown={res['unknown_slots']} ms={int((time.time() - t0) * 1000)} "
                      + " ".join(f"{q}:-{d['off_h']}/{d['switch_h']}" for q, d in res["queues"].items()))
    return JSONResponse({**res, "layout_method": layout["method"]},
                        headers={"Cache-Control": "public, max-age=300", "X-Layout-Method": layout["method"]})


@app.get("/crop")
def crop_schedule(
    url: str = Query(...),
    queue: str = Query("3.2"),
    debug: int = Query(0),
    pad: float = Query(DEFAULT_PAD, ge=0.0, le=0.3),
    size: int = Query(0, ge=0, le=2048),
    v: str = Query(""),  # CROP_VERSION з воркера — лише для обходу кешу
    h: str = Query(""),  # хеш картинки з воркера — нова картинка = нова адреса
    allow_fallback: int = Query(0),
):
    t0 = time.time()
    q = normalize_queue(queue)
    log("CROP_REQ", f"queue={q} debug={debug} v={v} url={url[:120]}")
    img = fetch_image(url)
    layout = get_layout(url, img)

    # Макет не впізнано — явна помилка замість випадкових шматків («3 at 16:0»)
    if not layout["ok"] and not debug and not allow_fallback:
        log("CROP_ERROR", f"layout_mismatch queue={q} reason={layout['fallback_reason']}")
        raise HTTPException(status_code=422, detail={
            "error": "layout_mismatch", "queue": q, "method": layout["method"],
            "found_circles": layout["found_circles"], "reason": layout["fallback_reason"],
        }, headers={"X-Layout-Method": layout["method"]})

    result, stats = center_circle_crop(img, layout, q, pad_ratio=pad, debug=bool(debug))
    meta = {"X-Layout-Method": layout["method"], "X-Ring-Fill": str(stats["ring_fill"]),
            "X-Crop-Box": ",".join(str(v) for v in stats["box"])}

    out = BytesIO()
    if debug:
        result.save(out, format="PNG")
        return Response(content=out.getvalue(), media_type="image/png", headers={**NO_STORE, **meta})

    if stats["ring_fill"] < MIN_RING_FILL and not allow_fallback:
        log("CROP_ERROR", f"empty_circle queue={q} fill={stats['ring_fill']}")
        raise HTTPException(status_code=422, detail={
            "error": "empty_circle", "queue": q, "ring_fill": stats["ring_fill"],
            "reason": f"ring fill {stats['ring_fill']} < {MIN_RING_FILL}",
        }, headers={"X-Layout-Method": layout["method"]})

    side = result.size[0]
    target = size if size else min(MAX_OUT_SIDE, max(MIN_OUT_SIDE, side))
    if target != side:
        result = result.resize((target, target), Image.LANCZOS)

    result.save(out, format="JPEG", quality=95, optimize=True, subsampling=0)
    log("CROP_REQ", f"queue={q} done side={target} bytes={out.tell()} ms={int((time.time() - t0) * 1000)}")
    return Response(content=out.getvalue(), media_type="image/jpeg",
                    headers={"Cache-Control": "public, max-age=300", **meta})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
