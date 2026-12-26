# NetraAI

### Explainable Diabetic Retinopathy Screening & Multimodal Diabetes Risk Assessment

![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)
![PyTorch](https://img.shields.io/badge/PyTorch-EE4C2C?logo=pytorch&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-000000?logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3FCF8E?logo=supabase&logoColor=white)

NetraAI is a research-oriented healthcare screening platform that combines computer vision, deep learning, explainable AI and multimodal machine learning. Its goal is to explore accessible screening workflows for diabetic retinopathy (DR) and metabolic risk through interpretable model outputs and an interactive web interface.

> **Research prototype:** NetraAI is not a clinically validated diagnostic device. Outputs are intended for research and demonstration, not independent diagnosis, treatment decisions or patient triage without professional review. Do not upload identifiable patient information to an unvalidated deployment.

## Table of contents

- [Project objectives](#project-objectives)
- [Features](#features)
- [Architecture](#architecture)
- [Machine learning and explainability](#machine-learning-and-explainability)
- [Model evaluation](#model-evaluation)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [Getting started](#getting-started)
- [API reference](#api-reference)
- [Testing](#testing)
- [Limitations and roadmap](#limitations-and-roadmap)

## Project objectives

- Explore retinal fundus image analysis for five-stage DR classification.
- Provide interpretable predictions using confidence estimates and visual explanations.
- Incorporate image-quality assessment into the screening workflow.
- Explore glycemic risk classification using glucose measurements and other clinical and lifestyle features.
- Connect trained ML models to a usable web interface and independent inference APIs.

## Features

| Capability | Description |
| --- | --- |
| DR severity grading | Predicts one of five ordered severity classes from a fundus image. |
| Enhanced inference | EfficientNet-B0, image preprocessing and test-time augmentation (TTA). |
| Probability analysis | Returns a predicted stage, confidence, per-stage probabilities and an expected stage score. |
| Explainable AI | Grad-CAM overlays and bounding boxes derived from model attention regions. |
| Image-quality metrics | Estimates sharpness, illumination and artifacts; reports a quality flag. |
| Diabetes risk research | CGMacros-based participant-level classification using CGM, clinical, nutrition and activity data. |
| Clinical dashboard | Patient intake and demographic components, screening history, probability graphs and report preview. |
| Interactive interface | Next.js, WebGL/Three.js visualization and multilingual interface components. |
| API serving | Separate FastAPI services for DR inference and glycemic risk assessment. |

The DR service is the primary retinal screening workflow. The glycemic-risk service is a separate research API; end-to-end integration and live validation of that service should be confirmed before demonstration.

## Architecture

```mermaid
flowchart TD
    U[Web interface: Next.js / React] -->|Fundus image| D[DR FastAPI service]
    D --> P[Image decoding and preprocessing]
    P --> Q[Image quality metrics]
    P --> E[EfficientNet-B0 + TTA]
    E --> S[Stage probabilities and confidence]
    E --> G[Grad-CAM overlay and regions]
    Q --> R[Structured screening response]
    S --> R
    G --> R
    R --> U
    U -. Data client .-> DB[(Supabase)]
    C[CGM CSV + clinical JSON] --> A[Independent glycemic-risk API]
    A --> F[Feature engineering and risk model]
    F --> O[Research risk assessment]
```

The dashed link represents the frontend data-client integration. The independent glycemic-risk API is shown separately rather than implying that every frontend workflow has been verified end to end.

## Machine learning and explainability

### Diabetic retinopathy

The current DR backend loads the model and weights from `dia-model/` and uses EfficientNet-B0 for five-class inference.

| Stage | Label |
| --- | --- |
| 0 | No DR |
| 1 | Mild non-proliferative DR |
| 2 | Moderate non-proliferative DR |
| 3 | Severe non-proliferative DR |
| 4 | Proliferative DR |

The inference pipeline decodes the input image, computes heuristic image-quality metrics, applies validation transformations and aggregates predictions through TTA. It returns class probabilities and the top-class confidence together with a probability-weighted expected severity score. The code also invokes a clinical-triage assessment module; its behavior and exposure in API responses require validation.

Grad-CAM (Gradient-weighted Class Activation Mapping) visualizes image regions that contribute to the classifier's output. The service also generates boxes from salient regions. These are model-explanation artifacts, not independently validated lesion detections or segmentation results.

Image-quality flags and confidence estimates should not be interpreted as guaranteed diagnostic reliability. Confidence calibration, rejection behavior and external validation are future work.

### Glycemic risk assessment

The separate diabetes research pipeline uses the CGMacros dataset with participant-level features derived from continuous glucose monitoring and related clinical, nutritional and activity information. It is designed to distinguish between healthy, pre-Type 2 diabetes and Type 2 diabetes groups.

The repository includes feature engineering, preprocessing, model experimentation and explainability dependencies such as scikit-learn, XGBoost, LightGBM and SHAP. It also contains a Groq-based LLM layer. Confirm the selected model artifact, active LLM workflow and service behavior before making deployment claims.

HbA1c is excluded from screening input because it is used to define the training label. Participant-level separation is essential when evaluating repeated observations from the same individual.

## Model evaluation

| Experiment | Metric | Status |
| --- | --- | --- |
| Earlier ResNet50 ordinal-regression experiment | Validation QWK: **0.8613** | Historical result documented in the original README |
| Current EfficientNet-B0 inference pipeline | QWK, class-wise recall, balanced accuracy, calibration and other metrics | Reproduce on a documented held-out dataset before reporting |
| Glycemic risk model | Participant-level classification metrics | Report after verified evaluation |

Quadratic Weighted Kappa (QWK) is an agreement metric that penalizes larger disagreements between ordered severity grades more heavily. It is **not** percentage accuracy.

The current backend contains fixed QWK and MSE reference values. These should not be presented as measured results for the served checkpoint unless they can be linked to a reproducible evaluation run, and they are not calculated for each uploaded image.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Deep learning and imaging | PyTorch, TorchVision, EfficientNet-B0, ResNet50 (historical experiment), OpenCV, Pillow |
| Data science | NumPy, Pandas, SciPy, scikit-learn, XGBoost, LightGBM, Joblib |
| Explainability | Grad-CAM, SHAP |
| Backend | Python, FastAPI, Uvicorn, Pydantic |
| Frontend | Next.js, React, TypeScript |
| 3D visualization | Three.js, React Three Fiber, WebGL |
| Data services | Supabase client |
| LLM components | Groq |
| Tests and experiments | pytest, Kaggle, GPU-enabled training |

## Repository structure

```text
DR_Prediction_Model/
├── backend/             # Primary DR inference API
├── dia-model/           # Current DR model, transforms and explainability
├── retinopathy/         # Separate DR inference components
├── api/                 # Glycemic risk API
├── diabetes/            # Diabetes inference components
├── config/              # Configuration
├── features/            # Feature engineering
├── modeling/            # ML model development
├── preprocessing/       # Data and image preparation
├── llm/                 # LLM-related components
├── experiments/         # Experimental workflows
├── artifacts/           # Trained-model / experiment artifacts
├── results/             # Evaluation outputs
├── src/app/             # Next.js frontend
├── public/              # Static assets
├── testing/             # Additional test utilities
├── tests/               # Automated tests
├── train.py             # Training entry point
├── predict.py           # Historical DR inference entry point
├── requirements.txt     # Python dependencies
├── package.json         # Frontend dependencies
└── .env.example         # Environment configuration template
```

Some modules represent earlier experiments or overlapping implementations. The current DR API uses `backend/main.py` with model components from `dia-model/`.

## Getting started

### Prerequisites

- Python and pip, using a version compatible with the checked-in requirements.
- Node.js and npm, using a version compatible with the checked-in package manifest.
- The current checkpoint at `dia-model/best_weights.pth`.
- Required glycemic-risk model artifacts if running that separate service.
- Supabase configuration for frontend functions that rely on it.
- Optional compatible GPU; the DR backend also supports CPU inference and selects an available compute device.

### 1. Clone and prepare the Python environment

```bash
git clone https://github.com/GoatedAry/DR_Prediction_Model.git
cd DR_Prediction_Model
python -m venv .venv
```

Windows PowerShell:

```powershell
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

Linux/macOS:

```bash
source .venv/bin/activate
python -m pip install -r requirements.txt
```

Check `backend/requirements.txt` for any additional backend dependencies that are not covered by the root requirements. Confirm that the expected checkpoint exists and matches the model architecture before starting the service.

### 2. Start the primary DR API

From the repository root, with the Python environment active:

```bash
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

- Service health: http://127.0.0.1:8000/
- Interactive API documentation: http://127.0.0.1:8000/docs

### 3. Start the independent diabetes risk API (optional)

In a second terminal, from the repository root:

```bash
python -m uvicorn api.server:app --host 127.0.0.1 --port 8001
```

- Service health: http://127.0.0.1:8001/health
- Interactive API documentation: http://127.0.0.1:8001/docs

Use a different port from the DR service. The original documentation notes that this risk API was not yet smoke-tested against a live request; verify its dependencies and model artifacts locally before relying on it.

### 4. Start the web interface

In a separate terminal:

```bash
npm ci
```

Copy the example environment template into `.env.local`:

Windows PowerShell:

```powershell
Copy-Item .env.example .env.local
```

Linux/macOS:

```bash
cp .env.example .env.local
```

Configure the relevant environment values, including the Supabase public URL and anonymous key:

```dotenv
NEXT_PUBLIC_SUPABASE_URL=your_supabase_project_url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your_supabase_anon_key
```

Do not place private service-role credentials or LLM provider secrets in public Next.js variables or commit them to the repository. Enable appropriate Supabase row-level security for any stored data.

```bash
npm run dev
```

Open http://localhost:3000. Confirm the frontend targets the intended backend address.

## API reference

### Diabetic retinopathy API

Base URL: `http://127.0.0.1:8000`

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/` | Backend status, device and model configuration |
| POST | `/predict` | Fundus image inference |
| POST | `/api/diagnose` | Alias for the DR inference endpoint |

Upload a single PNG or JPEG fundus image as the multipart field `file`.

```bash
curl -X POST http://127.0.0.1:8000/predict -F "file=@fundus.jpg"
```

In Windows PowerShell, use `curl.exe` instead of the `curl` alias if needed.

| Response field | Meaning |
| --- | --- |
| `integer_stage`, `stage_label` | Predicted severity grade and descriptive label |
| `continuous_score` | Probability-weighted expected grade |
| `clamped_score` | Current implementation returns the predicted stage as a float |
| `confidence` | Highest aggregated class probability; not a calibrated certainty estimate |
| `probabilities` | Aggregated probabilities for all five classes |
| `quality_gate` | Sharpness, illumination, artifact metrics and pass flag |
| `gradcam_base64` | Base64-encoded heatmap overlay |
| `bounding_boxes` | Saliency-derived region coordinates |
| `peak_qwk`, `val_mse_loss` | Fixed reference values in the current backend, not per-request metrics |

Empty or invalid uploads can return HTTP 400; inference errors can return HTTP 500.

### Diabetes / glycemic risk API

Base URL: `http://127.0.0.1:8001`

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/health` | Service health |
| POST | `/assess` | Risk assessment from CGM CSV and clinical JSON |

Submit multipart form fields:

- `cgm_file`: a CGMacros-format CSV with the expected glucose, activity and meal-related fields.
- `clinical_json`: clinical inputs as a JSON string (for example age, BMI, fasting glucose and other supported biomarkers).

Do not include HbA1c as a screening input. The API is intended for research risk categorization, not clinical diagnosis. Refer to the request schema and the CGMacros feature pipeline for exact required columns and units.

## Testing

```bash
python -m pytest
```

The repository includes API, augmentation and triage-related tests. Run the suite in a clean environment with the required artifacts. Also verify the frontend build, both service startup paths, valid and invalid image uploads, and the separate glycemic-risk API.

No test-pass count or deployment availability is asserted here without a fresh successful run.

## Limitations and roadmap

### Model reliability

- Reproduce performance for the exact served checkpoint and publish a model card.
- Use patient/participant-level splits, leakage checks, class-wise metrics and external validation.
- Calibrate probabilities and implement validated low-confidence or low-quality rejection behavior.
- Evaluate robustness across image sources and disease severity groups.

### Engineering and usability

- Consolidate overlapping DR implementations and clarify training versus serving entry points.
- Remove hardcoded evaluation metrics from inference responses or link them to verified model metadata.
- Verify both APIs and frontend integrations through automated end-to-end tests.
- Validate triage outputs, image-quality thresholds, heatmap alignment and PDF report consistency.
- Publish reproducible dependency and checkpoint setup instructions.

### Security and operational readiness

- Restrict CORS, validate uploads and limit request size and processing time.
- Add authentication, authorization and appropriate Supabase storage/database policies before using real patient data.
- Provide privacy-aware data retention, audit logging, and secrets management.
- Add CI, versioned model artifacts, monitoring, health checks and a reproducible deployment process.

## Contributors

NetraAI is a collaborative project. See the [GitHub contributor history](https://github.com/GoatedAry/DR_Prediction_Model/graphs/contributors) for contributions.

## Acknowledgements

This project builds on public research and open-source software, including PyTorch, the EfficientNet and ResNet architectures, Grad-CAM, and the CGMacros research dataset. Cite the exact papers, training datasets, pretrained weights and licenses used in the final model and ensure redistribution permissions are documented.

**Repository:** https://github.com/GoatedAry/DR_Prediction_Model
