from io import BytesIO
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
from PIL import Image
import requests

app = FastAPI()

QUEUE_POS = {
    "1.1": (0, 0), "1.2": (0, 1), "2.1": (0, 2),
    "2.2": (1, 0), "3.1": (1, 1), "3.2": (1, 2),
    "4.1": (2, 0), "4.2": (2, 1), "5.1": (2, 2),
    "5.2": (3, 0), "6.1": (3, 1), "6.2": (3, 2),
}

# Точні межі блока кіл (без білих рамок і нижньої легенди)
GRID_BOX = (0.012, 0.000, 0.988, 0.935)

# (top_trim, bottom_trim) у частках висоти клітинки для кожного рядка
ROW_TRIM = {
    0: (0.00, 0.10),
    1: (0.06, 0.08),
    2: (0.07, 0.08),
    3: (0.07, 0.09),
}

# (left_shift, right_shift) у частках ширини клітинки
COL_SHIFT = {
    0: (0.00, 0.00),
    1: (0.00, 0.00),
    2: (-0.01, -0.01),
}

# Точкові піксельні поправки (dx1, dy1, dx2, dy2) для конкретної черги
QUEUE_PX_OFFSET = {
    "3.1": (0, 0, 0, -4),
    "6.2": (0, 0, 0, -14),
}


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

    t_trim, b_trim = ROW_TRIM.get(row, (0.06, 0.08))
    l_shift, r_shift = COL_SHIFT.get(col, (0.0, 0.0))
    dx1, dy1, dx2, dy2 = QUEUE_PX_OFFSET.get(queue, (0, 0, 0, 0))

    x1 = int(round(left + col * cell_w + cell_w * l_shift + dx1))
    y1 = int(round(top + row * cell_h + cell_h * t_trim + dy1))
    x2 = int(round(left + (col + 1) * cell_w + cell_w * r_shift + dx2))
    y2 = int(round(top + (row + 1) * cell_h - cell_h * b_trim + dy2))

    x1 = max(0, min(w - 1, x1))
    y1 = max(0, min(h - 1, y1))
    x2 = max(x1 + 1, min(w, x2))
    y2 = max(y1 + 1, min(h, y2))

    cropped = img.crop((x1, y1, x2, y2))

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95, optimize=True)
    return Response(content=out.getvalue(), media_type="image/jpeg")