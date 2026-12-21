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

    # Межі сітки 4x3 без білих полів і нижньої легенди
    left = w * 0.045
    right = w * 0.955
    top = h * 0.010
    bottom = h * 0.905

    grid_w = right - left
    grid_h = bottom - top

    row, col = QUEUE_POS.get(queue, (1, 2))
    cell_w = grid_w / 3.0
    cell_h = grid_h / 4.0

    # Злегка ширший вертикальний захват, щоб не різати 0 зверху й 19 знизу
    pad_x = cell_w * 0.05
    pad_y = cell_h * 0.02

    box = (
        int(max(0, left + col * cell_w + pad_x)),
        int(max(0, top + row * cell_h + pad_y)),
        int(min(w, left + (col + 1) * cell_w - pad_x)),
        int(min(h, top + (row + 1) * cell_h - pad_y)),
    )

    cropped = img.crop(box)
    # Квадратне полотно без розтягування в Telegram
    side = max(cropped.width, cropped.height)
    canvas = Image.new("RGB", (side, side), (255, 255, 255))
    canvas.paste(cropped, ((side - cropped.width) // 2, (side - cropped.height) // 2))

    out = BytesIO()
    canvas.save(out, format="JPEG", quality=94)
    return Response(content=out.getvalue(), media_type="image/jpeg")