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

# (pad_top, pad_bot) у частках висоти комірки для кожного рядка 4x3
ROW_PADS = {
    0: (0.00, 0.08),
    1: (0.06, 0.05),
    2: (0.07, 0.05),
    3: (0.07, 0.01),
}

# Невеликий горизонтальний зсув (у частках ширини комірки), щоб цифри по краях не різало
COL_SHIFTS = {
    0: 0.00,
    1: 0.00,
    2: -0.01,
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

    # Робоча область сітки 4x3 без бокових рамок і нижньої легенди
    left = w * 0.012
    right = w * 0.988
    top = 0.0
    bottom = h * 0.955

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = (right - left) / 3.0
    cell_h = (bottom - top) / 4.0

    pad_top, pad_bot = ROW_PADS.get(row, (0.06, 0.05))
    shift_x = cell_w * COL_SHIFTS.get(col, 0.0)

    x1 = int(max(0, left + col * cell_w + shift_x))
    y1 = int(max(0, top + row * cell_h + cell_h * pad_top))
    x2 = int(min(w, left + (col + 1) * cell_w + shift_x))
    y2 = int(min(h, top + (row + 1) * cell_h - cell_h * pad_bot))

    cropped = img.crop((x1, y1, x2, y2))

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95, optimize=True)
    return Response(content=out.getvalue(), media_type="image/jpeg")