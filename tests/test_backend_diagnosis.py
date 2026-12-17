"""Integration tests for the DR FastAPI diagnosis backend and CGMacros screening API."""

import base64
import io

import cv2
import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from api.server import app as diabetes_app
from backend.main import app as dr_app


def _make_fundus_png(lesions: int = 0) -> bytes:
    img = np.zeros((512, 512, 3), dtype=np.uint8)
    cv2.circle(img, (256, 256), 220, (175, 85, 35), -1)
    cv2.circle(img, (170, 256), 28, (240, 185, 110), -1)
    rng = np.random.default_rng(1)
    for i in range(lesions):
        x, y = int(rng.integers(130, 380)), int(rng.integers(130, 380))
        if i % 2 == 0:
            cv2.circle(img, (x, y), int(rng.integers(3, 12)), (70, 15, 10), -1)
        else:
            cv2.circle(img, (x, y), int(rng.integers(2, 8)), (250, 230, 140), -1)
    buf = io.BytesIO()
    Image.fromarray(img).save(buf, format="PNG")
    return buf.getvalue()


def test_dr_backend_health():
    client = TestClient(dr_app)
    resp = client.get("/")
    assert resp.status_code == 200
    body = resp.json()
    assert body["weights"] == "dia-model/best_weights.pth"


def test_dr_predict_stages_and_gradcam():
    client = TestClient(dr_app)

    normal_resp = client.post(
        "/predict",
        files={"file": ("normal.png", _make_fundus_png(0), "image/png")},
    )
    assert normal_resp.status_code == 200
    normal_data = normal_resp.json()
    assert normal_data["integer_stage"] == 0
    assert normal_data["gradcam_base64"].startswith("data:image/png;base64,")

    severe_resp = client.post(
        "/api/diagnose",
        files={"file": ("severe.png", _make_fundus_png(40), "image/png")},
    )
    assert severe_resp.status_code == 200
    severe_data = severe_resp.json()
    assert severe_data["integer_stage"] > 0
    assert len(severe_data["probabilities"]) == 5
    assert abs(sum(severe_data["probabilities"]) - 1.0) < 0.02
    assert severe_data["gradcam_base64"].startswith("data:image/png;base64,")

    raw_b64 = severe_data["gradcam_base64"].split(",", 1)[1]
    decoded = cv2.imdecode(np.frombuffer(base64.b64decode(raw_b64), np.uint8), cv2.IMREAD_COLOR)
    assert decoded is not None
    assert decoded.shape == (224, 224, 3)


def test_diabetes_api_health():
    client = TestClient(diabetes_app)
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}
