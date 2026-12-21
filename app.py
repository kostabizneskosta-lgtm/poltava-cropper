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

# Індивідуальні відступи по рядках: (pad_top, pad_bot) у частках висоти комірки
ROW_PADS = {
    0: (0.00, 0.08),
    1: (0.08, 0.06),
    2: (0.08, 0.06),
    3: (0.08, 0.02),
}


def trim_white_edges(img: Image.Image, threshold: int = 246, pad: int = 4) -> Image.Image:
    """Зрізає суцільні білі краї з боків і зверху/знизу, щоб Telegram не розмивав поля."""
    gray = img.convert("L")
    w, h = gray.size
    px = gray.load()

    left = 0
    while left < w and all(px[left, y] >= threshold for y in range(0, h, 4)):
        left += 1

    right = w - 1
    while right > left and all(px[right, y] >= threshold for y in range(0, h, 4)):
        right -= 1

    top = 0
    while top < h and all(px[x, top] >= threshold for x in range(0, w, 4)):
        top += 1

    bottom = h - 1
    while bottom > top and all(px[x, bottom] >= threshold for x in range(0, w, 4)):
        bottom -= 1

    if right - left < 40 or bottom - top < 40:
        return img

    return img.crop((
        max(0, left - pad),
        max(0, top - pad),
        min(w, right + pad + 1),
        min(h, bottom + pad + 1),
    ))


@app.get("/crop")
def crop_schedule(url: str = Query(...), queue: str = Query("3.2")):
    if not url.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch image")

    img = Image.open(BytesIO(resp.content)).convert("RGB")
    w, h = img.size

    left = w * 0.015
    right = w * 0.985
    top = 0.0
    bottom = h * 0.915

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = (right - left) / 3.0
    cell_h = (bottom - top) / 4.0

    pad_top, pad_bot = ROW_PADS.get(row, (0.08, 0.06))

    x1 = int(max(0, left + col * cell_w))
    y1 = int(max(0, top + row * cell_h + cell_h * pad_top))
    x2 = int(min(w, left + (col + 1) * cell_w))
    y2 = int(min(h, top + (row + 1) * cell_h - cell_h * pad_bot))

    cropped = img.crop((x1, y1, x2, y2))
    cropped = trim_white_edges(cropped)

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95)
    return Response(content=out.getvalue(), media_type="image/jpeg")