=from io import BytesIO
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
from PIL import Image, ImageOps
import requests

app = FastAPI()

QUEUE_POS = {
    "1.1": (0, 0), "1.2": (0, 1), "2.1": (0, 2),
    "2.2": (1, 0), "3.1": (1, 1), "3.2": (1, 2),
    "4.1": (2, 0), "4.2": (2, 1), "5.1": (2, 2),
    "5.2": (3, 0), "6.1": (3, 1), "6.2": (3, 2),
}

GRID_BOX = (0.012, 0.000, 0.988, 0.945)


def fetch_image(url: str) -> Image.Image:
    if not url.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    try:
        resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"Fetch error: {exc}") from exc

    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Upstream HTTP {resp.status_code}")

    return Image.open(BytesIO(resp.content)).convert("RGB")


def center_circle_crop(cell: Image.Image, pad_ratio: float = 0.06) -> Image.Image:
    """Знаходить центр кольорового кола всередині клітинки й повертає рівний квадрат."""
    w, h = cell.size
    rgb = cell.load()

    # Пікселі, які не є чистим білим фоном (сегменти кола + цифри)
    xs = []
    ys = []
    step = 2
    for y in range(0, h, step):
        for x in range(0, w, step):
            r, g, b = rgb[x, y]
            if r < 238 or g < 238 or b < 238:
                xs.append(x)
                ys.append(y)

    if len(xs) < 50:
        return cell

    cx = sum(xs) / len(xs)
    cy = sum(ys) / len(ys)

    # Радіус за 95-м персентилем відстаней від центру (відсікає випадковий шум/легенду)
    dists = sorted(((x - cx) ** 2 + (y - cy) ** 2) ** 0.5 for x, y in zip(xs, ys))
    radius = dists[int(len(dists) * 0.95)]
    half = radius * (1.0 + pad_ratio)

    x1 = int(round(cx - half))
    y1 = int(round(cy - half))
    x2 = int(round(cx + half))
    y2 = int(round(cy + half))

    side = max(x2 - x1, y2 - y1, 64)
    canvas = Image.new("RGB", (side, side), (255, 255, 255))

    src_x1 = max(0, x1)
    src_y1 = max(0, y1)
    src_x2 = min(w, x2)
    src_y2 = min(h, y2)

    if src_x2 > src_x1 and src_y2 > src_y1:
        part = cell.crop((src_x1, src_y1, src_x2, src_y2))
        dst_x = src_x1 - x1
        dst_y = src_y1 - y1
        canvas.paste(part, (dst_x, dst_y))

    return ImageOps.pad(canvas, (side, side), color=(255, 255, 255))


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/crop")
def crop_schedule(url: str = Query(...), queue: str = Query("3.2")):
    img = fetch_image(url)
    w, h = img.size

    gx1, gy1, gx2, gy2 = GRID_BOX
    left = w * gx1
    right = w * gx2
    top = h * gy1
    bottom = h * gy2

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = (right - left) / 3.0
    cell_h = (bottom - top) / 4.0

    # Трохи розширюємо вікно пошуку, щоб центр кола не обрізався до автоцентрування
    x1 = int(max(0, left + col * cell_w - cell_w * 0.05))
    y1 = int(max(0, top + row * cell_h - cell_h * 0.08))
    x2 = int(min(w, left + (col + 1) * cell_w + cell_w * 0.05))
    y2 = int(min(h, top + (row + 1) * cell_h + cell_h * 0.04))

    cell = img.crop((x1, y1, x2, y2))
    cropped = center_circle_crop(cell, pad_ratio=0.05)

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95, optimize=True)
    return Response(content=out.getvalue(), media_type="image/jpeg")