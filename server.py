from __future__ import annotations

import base64
import io
import logging
import uuid
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import cv2
import numpy as np
import torch
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field
from huggingface_hub import hf_hub_download


ROOT = Path(__file__).resolve().parent
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("metric-measure")
# Force PyTorch attention fallback when xFormers CUDA ops are unavailable.
os.environ.setdefault("XFORMERS_DISABLED", "1")
DEFAULT_MODEL = "yx642/WildMoGe"
MODEL_ALIASES = {
    "wildmoge": "yx642/WildMoGe",
    "moge2": "Ruicheng/moge-2-vitl-normal",
}


@dataclass
class Analysis:
    image_id: str
    model_name: str
    original_size: tuple[int, int]
    inference_size: tuple[int, int]
    points: np.ndarray
    depth: np.ndarray
    mask: np.ndarray
    intrinsics: np.ndarray
    device: str


class Point2D(BaseModel):
    x: float
    y: float


class DistanceRequest(BaseModel):
    image_id: str
    points: list[Point2D] = Field(min_length=2, max_length=2)


class BoxRequest(BaseModel):
    image_id: str
    x1: float
    y1: float
    x2: float
    y2: float


class SampleRequest(BaseModel):
    image_id: str
    point: Point2D


_model = None
_model_name: str | None = None
_model_status = "idle"
_model_error: str | None = None
_device = "cuda" if torch.cuda.is_available() else "cpu"
_analyses: dict[str, Analysis] = {}

app = FastAPI(title="Metric Measure MVP")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def resolve_model_name(model_name: str | None) -> str:
    if not model_name:
        return DEFAULT_MODEL
    return MODEL_ALIASES.get(model_name.lower(), model_name)


def ensure_model_checkpoint(model_name: str) -> str:
    model_name = resolve_model_name(model_name)
    cache_root = Path(os.environ.get("HUGGINGFACE_HUB_CACHE", Path.home() / ".cache" / "huggingface" / "hub"))
    local_repo = cache_root / f"models--{model_name.replace('/', '--')}"
    local_snapshot = None
    if local_repo.exists():
        snapshots = sorted((local_repo / "snapshots").glob("*"))
        for snapshot in snapshots[::-1]:
            candidate = snapshot / "model.pt"
            if candidate.exists():
                local_snapshot = candidate
                break
    if local_snapshot is not None:
        logger.info("using local checkpoint: %s", local_snapshot)
        return str(local_snapshot)

    logger.info("resolving checkpoint: %s", model_name)
    checkpoint_path = hf_hub_download(
        repo_id=model_name,
        repo_type="model",
        filename="model.pt",
        etag_timeout=int(os.environ.get("HF_HUB_ETAG_TIMEOUT", "20")),
        download_timeout=int(os.environ.get("HF_HUB_DOWNLOAD_TIMEOUT", "120")),
    )
    logger.info("checkpoint ready: %s", checkpoint_path)
    return checkpoint_path


def load_model(model_name: str):
    global _model, _model_name, _model_status, _model_error
    model_name = resolve_model_name(model_name)
    if _model is not None and _model_name == model_name:
        logger.info("model cache hit: %s", model_name)
        return _model

    from moge.model.v2 import MoGeModel

    _model_status = "loading"
    _model_error = None
    logger.info("loading model: %s on %s", model_name, _device)
    checkpoint_path = ensure_model_checkpoint(model_name)
    logger.info("building model from checkpoint: %s", checkpoint_path)
    model = MoGeModel.from_pretrained(checkpoint_path).to(_device).eval()
    if _device == "cuda":
        model = model.half()
    _model = model
    _model_name = model_name
    _model_status = "ready"
    logger.info("model ready: %s", model_name)
    return _model


def decode_image(data: bytes) -> np.ndarray:
    try:
        image = Image.open(io.BytesIO(data)).convert("RGB")
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"failed to read image: {exc}") from exc
    return np.asarray(image)


def resize_for_inference(image: np.ndarray, max_size: int) -> tuple[np.ndarray, tuple[int, int]]:
    height, width = image.shape[:2]
    if max_size <= 0 or max(height, width) <= max_size:
        return image, (width, height)
    scale = max_size / max(height, width)
    new_width = max(16, int(round(width * scale)))
    new_height = max(16, int(round(height * scale)))
    resized = cv2.resize(image, (new_width, new_height), interpolation=cv2.INTER_AREA)
    return resized, (new_width, new_height)


def colorize_depth(depth: np.ndarray, mask: np.ndarray) -> str:
    valid = mask & np.isfinite(depth) & (depth > 0)
    if not np.any(valid):
        vis = np.zeros((*depth.shape, 3), dtype=np.uint8)
    else:
        lo, hi = np.percentile(depth[valid], [2, 98])
        if not np.isfinite(lo) or not np.isfinite(hi) or hi <= lo:
            lo, hi = float(depth[valid].min()), float(depth[valid].max())
        norm = np.clip((depth - lo) / max(hi - lo, 1e-6), 0, 1)
        gray = (255 - norm * 255).astype(np.uint8)
        vis = cv2.applyColorMap(gray, cv2.COLORMAP_TURBO)
        vis[~valid] = (38, 38, 38)
    ok, encoded = cv2.imencode(".png", vis)
    if not ok:
        raise HTTPException(status_code=500, detail="failed to encode depth preview")
    payload = base64.b64encode(encoded.tobytes()).decode("ascii")
    return f"data:image/png;base64,{payload}"


def analysis_or_404(image_id: str) -> Analysis:
    analysis = _analyses.get(image_id)
    if analysis is None:
        raise HTTPException(status_code=404, detail="analysis not found; run AI depth first")
    return analysis


def to_inference_xy(analysis: Analysis, point: Point2D | tuple[float, float]) -> tuple[float, float]:
    if isinstance(point, Point2D):
        x, y = point.x, point.y
    else:
        x, y = point
    original_width, original_height = analysis.original_size
    inference_width, inference_height = analysis.inference_size
    return (
        x * inference_width / original_width,
        y * inference_height / original_height,
    )


def nearest_valid_point(
    analysis: Analysis,
    x: float,
    y: float,
    radius: int = 6,
) -> tuple[np.ndarray, tuple[int, int], float]:
    height, width = analysis.mask.shape
    cx = int(round(np.clip(x, 0, width - 1)))
    cy = int(round(np.clip(y, 0, height - 1)))

    best = None
    best_dist = float("inf")
    for r in range(radius + 1):
        x0, x1 = max(0, cx - r), min(width - 1, cx + r)
        y0, y1 = max(0, cy - r), min(height - 1, cy + r)
        for yy in range(y0, y1 + 1):
            for xx in range(x0, x1 + 1):
                if not analysis.mask[yy, xx]:
                    continue
                point = analysis.points[yy, xx]
                if not np.isfinite(point).all():
                    continue
                dist = (xx - x) ** 2 + (yy - y) ** 2
                if dist < best_dist:
                    best = (point.astype(np.float64), (xx, yy), float(analysis.depth[yy, xx]))
                    best_dist = dist
        if best is not None:
            return best

    raise HTTPException(status_code=422, detail="no valid depth near selected point")


def robust_pair_distances(
    analysis: Analysis,
    pairs: list[tuple[tuple[float, float], tuple[float, float]]],
) -> tuple[float, list[float]]:
    distances: list[float] = []
    for a, b in pairs:
        try:
            pa, _, _ = nearest_valid_point(analysis, a[0], a[1], radius=5)
            pb, _, _ = nearest_valid_point(analysis, b[0], b[1], radius=5)
        except HTTPException:
            continue
        value = float(np.linalg.norm(pa - pb))
        if np.isfinite(value) and value > 0:
            distances.append(value)
    if not distances:
        raise HTTPException(status_code=422, detail="not enough valid depth samples in selected box")
    return float(np.median(distances)), distances


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "device": _device,
        "cuda": torch.cuda.is_available(),
        "model_loaded": _model_name,
        "model_status": _model_status,
        "model_error": _model_error,
        "analyses": len(_analyses),
    }


@app.post("/api/analyze")
async def analyze(
    image: UploadFile = File(...),
    model_name: str = Form(DEFAULT_MODEL),
    max_size: int = Form(768),
    resolution_level: int = Form(9),
    fov_x: float | None = Form(None),
):
    data = await image.read()
    rgb = decode_image(data)
    original_height, original_width = rgb.shape[:2]
    inference_rgb, inference_size = resize_for_inference(rgb, max_size)

    model_name = resolve_model_name(model_name)
    try:
        logger.info(
            "analyze request: model=%s max_size=%s resolution_level=%s",
            model_name,
            max_size,
            resolution_level,
        )
        model = load_model(model_name)
        logger.info("model loaded, building tensor")
        tensor = torch.tensor(
            inference_rgb / 255.0,
            dtype=torch.float32,
            device=_device,
        ).permute(2, 0, 1)

        with torch.no_grad():
            logger.info("running infer")
            output = model.infer(
                tensor,
                fov_x=fov_x,
                resolution_level=resolution_level,
                use_fp16=_device == "cuda",
            )
        logger.info("infer finished")
    except Exception as exc:  # noqa: BLE001
        global _model_status, _model_error
        _model_status = "error"
        _model_error = str(exc)
        logger.exception("analyze failed")
        message = str(exc)
        if "ReadTimeout" in message or "timed out" in message.lower():
            raise HTTPException(
                status_code=504,
                detail="model download timed out; check network or cache",
            ) from exc
        raise HTTPException(status_code=500, detail=f"analyze failed: {exc}") from exc

    points = output["points"].detach().float().cpu().numpy()
    depth = output["depth"].detach().float().cpu().numpy()
    mask = output["mask"].detach().cpu().numpy().astype(bool)
    intrinsics = output["intrinsics"].detach().float().cpu().numpy()

    image_id = uuid.uuid4().hex
    analysis = Analysis(
        image_id=image_id,
        model_name=model_name,
        original_size=(original_width, original_height),
        inference_size=inference_size,
        points=points,
        depth=depth,
        mask=mask,
        intrinsics=intrinsics,
        device=_device,
    )
    _analyses[image_id] = analysis

    valid = mask & np.isfinite(depth) & (depth > 0)
    depth_min = float(np.percentile(depth[valid], 2)) if np.any(valid) else None
    depth_max = float(np.percentile(depth[valid], 98)) if np.any(valid) else None
    return {
        "image_id": image_id,
        "model": model_name,
        "device": _device,
        "original_size": {"width": original_width, "height": original_height},
        "inference_size": {"width": inference_size[0], "height": inference_size[1]},
        "valid_ratio": float(np.mean(mask)),
        "depth_min": depth_min,
        "depth_max": depth_max,
        "intrinsics": intrinsics.tolist(),
        "depth_preview": colorize_depth(depth, mask),
    }


@app.post("/api/measure/distance")
def measure_distance(payload: DistanceRequest):
    analysis = analysis_or_404(payload.image_id)
    p0_xy = to_inference_xy(analysis, payload.points[0])
    p1_xy = to_inference_xy(analysis, payload.points[1])
    p0, idx0, depth0 = nearest_valid_point(analysis, *p0_xy)
    p1, idx1, depth1 = nearest_valid_point(analysis, *p1_xy)
    meters = float(np.linalg.norm(p0 - p1))
    return {
        "type": "distance",
        "meters": meters,
        "depths": [depth0, depth1],
        "sample_pixels": [{"x": idx0[0], "y": idx0[1]}, {"x": idx1[0], "y": idx1[1]}],
        "source": "moge_point_map",
    }


@app.post("/api/measure/box")
def measure_box(payload: BoxRequest):
    analysis = analysis_or_404(payload.image_id)
    ax, ay = to_inference_xy(analysis, (payload.x1, payload.y1))
    bx, by = to_inference_xy(analysis, (payload.x2, payload.y2))
    left, right = sorted((ax, bx))
    top, bottom = sorted((ay, by))
    if right - left < 4 or bottom - top < 4:
        raise HTTPException(status_code=422, detail="box is too small")

    y_samples = np.linspace(top, bottom, 7)
    x_samples = np.linspace(left, right, 7)
    width_pairs = [((left, y), (right, y)) for y in y_samples]
    height_pairs = [((x, top), (x, bottom)) for x in x_samples]

    width, width_samples = robust_pair_distances(analysis, width_pairs)
    height, height_samples = robust_pair_distances(analysis, height_pairs)
    diagonal, diagonal_samples = robust_pair_distances(analysis, [((left, top), (right, bottom)), ((left, bottom), (right, top))])
    total_samples = len(width_pairs) + len(height_pairs) + 2
    valid_samples = len(width_samples) + len(height_samples) + len(diagonal_samples)

    return {
        "type": "box",
        "width_meters": width,
        "height_meters": height,
        "diagonal_meters": diagonal,
        "valid_samples": valid_samples,
        "total_samples": total_samples,
        "confidence": min(1.0, valid_samples / total_samples),
        "source": "moge_point_map",
    }


@app.post("/api/measure/sample")
def measure_sample(payload: SampleRequest):
    analysis = analysis_or_404(payload.image_id)
    px, py = to_inference_xy(analysis, payload.point)
    point, idx, depth = nearest_valid_point(analysis, px, py)
    return {
        "type": "sample",
        "depth_meters": float(depth),
        "point_meters": point.tolist(),
        "sample_pixel": {"x": idx[0], "y": idx[1]},
        "source": "moge_point_map",
    }


@app.get("/")
def index():
    return FileResponse(ROOT / "index.html")


app.mount("/", StaticFiles(directory=ROOT), name="static")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("server:app", host="127.0.0.1", port=8765, reload=False)
