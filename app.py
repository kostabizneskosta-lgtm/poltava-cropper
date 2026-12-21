from io import BytesIO
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
import numpy as np
from PIL import Image
import requests

app = FastAPI()

QUEUE_POS = {
    "1.1": (0, 0), "1.2": (0, 1), "2.1": (0, 2),
    "2.2": (1, 0), "3.1": (1, 1), "3.2": (1, 2),
    "4.1": (2, 0), "4.2": (2, 1), "5.1": (2, 2),
    "5.2": (3, 0), "6.1": (3, 1), "6.2": (3, 2),
}


def find_circle_box(cell: Image.Image) -> tuple[int, int, int, int]:
    """Знаходить центр діаграми в комірці та повертає рівний квадрат навколо неї."""
    arr = np.asarray(cell.convert("RGB"), dtype=np.int16)
    h, w, _ = arr.shape

    # Кольорові сектори (зелений, рожевий, жовтий) мають вищу насиченість, ніж білий центр і фон
    sat = arr.max(axis=2) - arr.min(axis=2)
    mask = sat > 35

    ys, xs = np.where(mask)
    if len(xs) < 100:
        return (0, 0, w, h)

    # Відсікаємо викиди по персентилях, щоб сусіднє коло не тягнуло центр
    x1, x2 = np.percentile(xs, [2, 98])
    y1, y2 = np.percentile(ys, [2, 98])

    cx = (x1 + x2) / 2.0
    cy = (y1 + y2) / 2.0
    radius = max((x2 - x1), (y2 - y1)) / 2.0 * 1.06

    left = int(max(0, cx - radius))
    right = int(min(w, cx + radius))
    top = int(max(0, cy - radius))
    bottom = int(min(h, cy + radius))
    return (left, top, right, bottom)


@app.get("/crop")
def crop_schedule(url: str = Query(...), queue: str = Query("3.2")):
    if not url.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail="Failed to fetch image")

    img = Image.open(BytesIO(resp.content)).convert("RGB")
    w, h = img.size

    # Груба сітка 4x3 без нижньої легенди
    grid_h = h * 0.915
    row, col = QUEUE_POS.get(queue, (1, 2))

    cell_w = w / 3.0
    cell_h = grid_h / 4.0

    # Беремо комірку з невеликим запасом, щоб автоцентр мав простір
    margin_x = cell_w * 0.08
    margin_y = cell_h * 0.08

    cell = img.crop((
        int(max(0, col * cell_w - margin_x)),
        int(max(0, row * cell_h - margin_y)),
        int(min(w, (col + 1) * cell_w + margin_x)),
        int(min(h, (row + 1) * cell_h + margin_y)),
    ))

    box = find_circle_box(cell)
    cropped = cell.crop(box)

    out = BytesIO()
    cropped.save(out, format="JPEG", quality=95)
    return Response(content=out.getvalue(), media_type="image/jpeg")