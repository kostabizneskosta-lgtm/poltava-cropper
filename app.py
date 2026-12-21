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

@app.get("/crop")
def crop_schedule(url: str = Query(...), queue: str = Query("3.2")):
    if not url.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch image")

    img = Image.open(BytesIO(resp.content)).convert("RGB")
    w, h = img.size

    # Межі сітки 4x3 без нижньої легенди
    left = w * 0.03
    right = w * 0.97
    top = 0.0
    bottom = h * 0.915

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = (right - left) / 3.0
    cell_h = (bottom - top) / 4.0

    pad_x = cell_w * 0.03
    pad_y_top = cell_h * 0.08 if row > 0 else 0.0
    pad_y_bot = cell_h * 0.04

    box = (
        int(max(0, left + col * cell_w + pad_x)),
        int(max(0, top + row * cell_h - pad_y_top)),
        int(min(w, left + (col + 1) * cell_w - pad_x)),
        int(min(h, top + (row + 1) * cell_h + pad_y_bot)),
    )

    cropped = img.crop(box)

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95)
    return Response(content=out.getvalue(), media_type="image/jpeg")