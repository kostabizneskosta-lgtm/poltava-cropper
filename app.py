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

    # Відсікаємо нижню легенду з кольорами
    grid_h = h * 0.91
    row, col = QUEUE_POS.get(queue, (1, 2))

    cell_w = w / 3.0
    cell_h = grid_h / 4.0

    box = (
        int(max(0, col * cell_w)),
        int(max(0, row * cell_h)),
        int(min(w, (col + 1) * cell_w)),
        int(min(h, (row + 1) * cell_h)),
    )

    cropped = img.crop(box)
    out = BytesIO()
    cropped.save(out, format="JPEG", quality=92)
    return Response(content=out.getvalue(), media_type="image/jpeg")