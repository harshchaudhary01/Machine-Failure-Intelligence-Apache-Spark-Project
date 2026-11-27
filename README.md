# Machine Failure Intelligence System (PySpark + Flask)

An extension of the original Machine Failure Prediction project. The model is still a **PySpark MLlib Logistic Regression pipeline** trained on the **UCI AI4I 2020** dataset. The dashboard now adds probability output, charts, a what-if simulator, saved prediction history, CSV export, test-set metrics and optional batch prediction.

## Folder structure

```text
MachineFailureIntelligence/
├── data/ai4i2020.csv            # dataset (unchanged)
├── models/model_pipeline.py     # PySpark training + evaluation (writes the model and metrics.json)
├── frontend/
│   ├── app.py                   # Flask routes + loads the saved model + calls it
│   ├── helpers.py               # validation, dataset analytics (csv module), SQLite history, recommendations
│   ├── templates/index.html     # the single dashboard page (7 sections)
│   └── static/
│       ├── style.css            # light theme
│       └── app.js               # forms, Chart.js charts, history table, simulator, batch
├── artifacts/                   # generated: best_model/, metrics.json, predictions.db
├── Dockerfile  requirements.txt  README.md  PROJECT_EXPLANATION.md
```

## Run locally (Python 3.11 and Java 17)

```bash
pip install -r requirements.txt
python models/model_pipeline.py     # trains, evaluates on the test split, saves artifacts/best_model and artifacts/metrics.json
python frontend/app.py              # starts Flask
```

Open http://localhost:5000

If the model has not been trained yet the app still starts; the dashboard shows "Model not available" and the prediction buttons return a clear message.

## Run with Docker

```bash
docker build -t machine-failure-prediction .
docker run --rm -p 5000:5000 machine-failure-prediction
```

Training runs during the image build. Prediction history is stored inside the container, so it is lost when the container is removed. To keep it, mount the artifacts folder as a volume, for example `-v "$(pwd)/artifacts:/app/artifacts"` after training once locally.

## Dependencies

`Flask`, `pyspark` (needs Java 17), `numpy` (see `requirements.txt`). The browser loads **Chart.js 4.4.1 from the jsDelivr CDN**. No Node.js or other framework is used.

**Offline charts:** download https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js and save it as `frontend/static/vendor/chart.umd.min.js`. The page falls back to that file when the CDN is unreachable.

## Features

| Section | What it does |
|---|---|
| Overview | Counts of predictions made through the app (from SQLite, not dataset rows), model type, model status (Ready only if the saved model loaded), shortcuts |
| Predict condition | 6 validated inputs, 4 editable presets (calculated from dataset medians and percentiles), Failure / No Failure, failure probability bar, timestamp, inputs used, rule-based suggestions, disclaimer, export of the latest prediction |
| Sensor analytics | Your last input placed inside each sensor's dataset range, plus Graph A (failure distribution), Graph B (air vs process temperature and histograms of rpm, torque, tool wear, temperatures) and Graph E (rpm vs torque scatter) |
| What-if simulator | Original vs modified readings, both run through the saved model; shows both classes, both probabilities and whether the class changed. Not saved to history |
| Prediction history | Graph F (predictions over time), searchable / filterable / sortable / paginated table, export CSV, clear history with confirmation |
| Model performance | Graph C (accuracy, precision, recall, F1 on the test split), Graph D (confusion matrix), record counts and explanation |
| Batch prediction | Upload CSV (dataset column names, max 2 MB, 1000 rows), per-row validation, results table, download results |

## Prediction history

- Stored in **`artifacts/predictions.db`** (SQLite, table `predictions`). It survives restarts.
- Only completed predictions from the Predict page are saved. Invalid requests, simulations and batch uploads are not.
- **To clear it:** use "Clear history" on the Prediction history page, or stop the app and delete `artifacts/predictions.db`.
- If the file is ever corrupted it is renamed to `predictions.corrupt` and a fresh database is created.

## How the input reaches the PySpark model

1. The browser sends the six values as JSON to `POST /api/predict`.
2. `helpers.validate_reading` checks them (missing, non-numeric, impossible values are rejected; values outside the dataset range only produce a warning).
3. `app.predict_rows` builds a one-row Spark DataFrame with the same column names used in training.
4. `PipelineModel.transform` runs the saved stages: `StringIndexer` (machine type) -> `VectorAssembler` -> `LogisticRegression`. No preprocessing is repeated in Flask.
5. `prediction` gives the class. `probability` is a 2-element vector; the label column is the raw 0/1 `Machine failure` value, so **index 1 is the failure probability**. `app.start_services` checks the classifier is binary and reads its decision threshold (0.5 by default).
6. The result is saved to SQLite and returned as JSON.

## Model evaluation

`models/model_pipeline.py` uses `randomSplit([0.7, 0.3], seed=42)`, evaluates on the 30% test split, and writes accuracy, precision, recall and F1 for the failure class (label 1), the confusion matrix and record counts to `artifacts/metrics.json`. The dashboard only displays what is in that file. Failures are about 3.4% of the data, so the metrics page also shows the accuracy of a model that always predicts "no failure".

The original model was kept as it was (no class weights), so recall on the failure class may be low. See PROJECT_EXPLANATION.md for the viva answer and a possible improvement.

## Rule-based recommendations

Fixed if/else text: Failure -> verify readings and arrange an inspection; No Failure -> continue normal monitoring and the regular schedule; out-of-range values -> check the measurement and equipment documentation. They do not identify a failed part, give engineering thresholds or estimate remaining life.

## Notes on the original project files

The original README and PROJECT_EXPLANATION described a training script with data cleaning, class weights, a Random Forest comparison and a `StandardScaler`. The `model_pipeline.py` that was actually in the project had none of these (it trains a single Logistic Regression with `StringIndexer` and `VectorAssembler`). The documents here now describe the code that really exists.
