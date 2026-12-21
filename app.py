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
    0: (0.00, 0.10),
    1: (0.06, 0.08),
    2: (0.06, 0.08),
    3: (0.06, 0.02),
}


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
    bottom = h * 0.935

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = (right - left) / 3.0
    cell_h = (bottom - top) / 4.0

    pad_top, pad_bot = ROW_PADS.get(row, (0.06, 0.08))

    x1 = int(max(0, left + col * cell_w))
    y1 = int(max(0, top + row * cell_h + cell_h * pad_top))
    x2 = int(min(w, left + (col + 1) * cell_w))
    y2 = int(min(h, top + (row + 1) * cell_h - cell_h * pad_bot))

    cropped = img.crop((x1, y1, x2, y2))

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95)
    return Response(content=out.getvalue(), media_type="image/jpeg")