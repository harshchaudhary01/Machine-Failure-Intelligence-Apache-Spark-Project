from pathlib import Path
import csv
import io
import json

from flask import Flask, request, render_template, jsonify, Response
from pyspark.sql import SparkSession
from pyspark.ml import PipelineModel

import helpers

ROOT = Path(__file__).resolve().parents[1]
MODEL_PATH = ROOT / "artifacts" / "best_model"
METRICS_PATH = ROOT / "artifacts" / "metrics.json"

MAX_UPLOAD_BYTES = 2 * 1024 * 1024   # 2 MB limit for batch CSV files
MAX_BATCH_ROWS = 1000

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES

# These are filled once when the app starts.
spark = None
model = None
model_error = None          # text shown in the dashboard if the model could not be loaded
failure_threshold = 0.5     # read from the saved model in start_services()
metrics = None              # test-set metrics written by models/model_pipeline.py
dataset = None              # dataset analytics prepared from the CSV


# ---------------------------------------------------------------
# Start-up: load dataset analytics, history database, metrics and model
# ---------------------------------------------------------------
def start_services():
    global spark, model, model_error, failure_threshold, metrics, dataset

    dataset = helpers.load_dataset()
    helpers.init_history()

    if METRICS_PATH.exists():
        try:
            with open(METRICS_PATH, "r", encoding="utf-8") as file:
                metrics = json.load(file)
        except (OSError, ValueError):
            metrics = None

    if not MODEL_PATH.exists():
        model_error = "Trained model not found. Run `python models/model_pipeline.py` first."
        return

    try:
        spark = (SparkSession.builder.appName("MachineFailurePredictionWeb")
                 .master("local[*]").config("spark.sql.shuffle.partitions", "4").getOrCreate())
        loaded_model = PipelineModel.load(str(MODEL_PATH))

        # The last stage is the Logistic Regression model.
        # Its labels are 0 and 1 (not re-indexed), so probability[1] is the failure probability.
        classifier = loaded_model.stages[-1]
        if classifier.numClasses != 2:
            raise RuntimeError("Expected a binary classifier.")
        failure_threshold = classifier.getThreshold()
        model = loaded_model
    except Exception as exc:
        model = None
        model_error = "The saved model could not be loaded. Re-run the training script. (%s)" % type(exc).__name__


# ---------------------------------------------------------------
# Prediction: the only place where the Spark model is called
# ---------------------------------------------------------------
def predict_rows(readings):
    """Run the saved pipeline on a list of validated readings.

    Each reading is a dict with keys type, air, process, rpm, torque, wear.
    Returns a list of dicts: {"predicted_class", "failure_probability"} in the same order.
    """
    schema = ["row_id"] + helpers.FEATURE_COLUMNS
    rows = []
    for number, reading in enumerate(readings):
        rows.append((number, reading["type"], float(reading["air"]), float(reading["process"]),
                     float(reading["rpm"]), float(reading["torque"]), float(reading["wear"])))
    input_df = spark.createDataFrame(rows, schema=schema)

    # The pipeline does the preprocessing (StringIndexer + VectorAssembler) itself.
    output = model.transform(input_df).select("row_id", "prediction", "probability").collect()

    results = [None] * len(readings)
    for row in output:
        failure_probability = float(row["probability"][1])   # index 1 = label 1 = failure
        predicted_class = "Failure" if int(row["prediction"]) == 1 else "No Failure"
        results[row["row_id"]] = {
            "predicted_class": predicted_class,
            "failure_probability": failure_probability,
        }
    return results


def model_unavailable_response():
    message = model_error or "The model is not available."
    return jsonify({"ok": False, "error": message}), 503


# ---------------------------------------------------------------
# Pages
# ---------------------------------------------------------------
@app.route("/")
def home():
    return render_template("index.html")


# ---------------------------------------------------------------
# Overview
# ---------------------------------------------------------------
@app.route("/api/overview")
def overview():
    try:
        counts = helpers.history_counts()
        history_ok = True
    except Exception:
        counts = {"total": 0, "failure": 0, "no_failure": 0}
        history_ok = False
    return jsonify({
        "ok": True,
        "model_type": "Logistic Regression (PySpark MLlib)",
        "model_ready": model is not None,
        "model_message": model_error,
        "history_ok": history_ok,
        "counts": counts,
        "ranges": dataset["ranges"],
        "presets": dataset["presets"],
        "threshold": failure_threshold,
    })


# ---------------------------------------------------------------
# Single prediction
# ---------------------------------------------------------------
@app.route("/api/predict", methods=["POST"])
def predict():
    if model is None:
        return model_unavailable_response()

    values, errors, warnings = helpers.validate_reading(request.get_json(silent=True), dataset["ranges"])
    if errors:
        return jsonify({"ok": False, "errors": errors, "error": "Please correct the highlighted inputs."}), 400

    try:
        result = predict_rows([values])[0]
    except Exception:
        return jsonify({"ok": False, "error": "Prediction could not be completed. Please try again."}), 500

    try:
        new_id, timestamp = helpers.save_prediction(values, result["predicted_class"], result["failure_probability"])
    except Exception:
        return jsonify({"ok": False, "error": "The prediction was made but could not be saved to history."}), 500

    return jsonify({
        "ok": True,
        "id": new_id,
        "timestamp": timestamp,
        "values": values,
        "predicted_class": result["predicted_class"],
        "failure_probability": result["failure_probability"],
        "threshold": failure_threshold,
        "warnings": warnings,
        "recommendations": helpers.build_recommendations(result["predicted_class"], warnings),
    })


# ---------------------------------------------------------------
# What-if simulation (runs the saved model twice; nothing is saved to history)
# ---------------------------------------------------------------
@app.route("/api/simulate", methods=["POST"])
def simulate():
    if model is None:
        return model_unavailable_response()

    body = request.get_json(silent=True) or {}
    original, original_errors, original_warnings = helpers.validate_reading(body.get("original"), dataset["ranges"])
    modified, modified_errors, modified_warnings = helpers.validate_reading(body.get("modified"), dataset["ranges"])
    if original_errors or modified_errors:
        return jsonify({"ok": False, "error": "Please correct the highlighted inputs.",
                        "original_errors": original_errors, "modified_errors": modified_errors}), 400

    try:
        original_result, modified_result = predict_rows([original, modified])
    except Exception:
        return jsonify({"ok": False, "error": "Simulation could not be completed. Please try again."}), 500

    return jsonify({
        "ok": True,
        "original": {"values": original, "warnings": original_warnings, **original_result},
        "modified": {"values": modified, "warnings": modified_warnings, **modified_result},
        "class_changed": original_result["predicted_class"] != modified_result["predicted_class"],
    })


# ---------------------------------------------------------------
# Dataset analytics (dataset-level, NOT prediction history)
# ---------------------------------------------------------------
@app.route("/api/analytics/distribution")
def analytics_distribution():
    return jsonify({"ok": True, "total": dataset["total"],
                    "failure": dataset["failure"], "no_failure": dataset["no_failure"]})


@app.route("/api/analytics/histograms")
def analytics_histograms():
    return jsonify({"ok": True, "histograms": dataset["histograms"], "ranges": dataset["ranges"]})


@app.route("/api/analytics/sample")
def analytics_sample():
    return jsonify({
        "ok": True,
        "failure": dataset["sample"]["failure"],
        "no_failure": dataset["sample"]["no_failure"],
        "note": "All %d failure records and a fixed random sample of %d non-failure records."
                % (len(dataset["sample"]["failure"]), len(dataset["sample"]["no_failure"])),
    })


# ---------------------------------------------------------------
# Model performance (read from artifacts/metrics.json written during training)
# ---------------------------------------------------------------
@app.route("/api/model/metrics")
def model_metrics():
    if metrics is None:
        return jsonify({"ok": False, "error": "No metrics found. Run `python models/model_pipeline.py` to create them."}), 404
    return jsonify({"ok": True, "metrics": metrics})


# ---------------------------------------------------------------
# Prediction history
# ---------------------------------------------------------------
@app.route("/api/history")
def history():
    search = request.args.get("q", "").strip()[:50]
    predicted_class = request.args.get("class", "")
    sort_order = request.args.get("sort", "desc")
    try:
        page = max(1, int(request.args.get("page", 1)))
    except ValueError:
        page = 1
    per_page = 10
    try:
        total, rows = helpers.query_history(search, predicted_class, sort_order, page, per_page)
    except Exception:
        return jsonify({"ok": False, "error": "Prediction history could not be read."}), 500
    return jsonify({"ok": True, "total": total, "page": page, "per_page": per_page, "rows": rows})


@app.route("/api/history/chart")
def history_chart():
    try:
        data = helpers.history_over_time()
    except Exception:
        return jsonify({"ok": False, "error": "Prediction history could not be read."}), 500
    return jsonify({"ok": True, **data})


@app.route("/api/history/clear", methods=["POST"])
def history_clear():
    try:
        helpers.clear_history()
    except Exception:
        return jsonify({"ok": False, "error": "History could not be cleared."}), 500
    return jsonify({"ok": True})


def rows_to_csv(rows):
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["id", "timestamp_utc", "machine_type", "air_temperature_K", "process_temperature_K",
                     "rotational_speed_rpm", "torque_Nm", "tool_wear_min", "predicted_class", "failure_probability"])
    for row in rows:
        probability = "" if row["failure_probability"] is None else "%.6f" % row["failure_probability"]
        writer.writerow([row["id"], row["timestamp"], row["machine_type"], row["air_temperature"],
                         row["process_temperature"], row["rotational_speed"], row["torque"],
                         row["tool_wear"], row["predicted_class"], probability])
    return output.getvalue()


@app.route("/api/history/export.csv")
def history_export():
    latest_only = request.args.get("latest") == "1"
    try:
        rows = helpers.all_history_rows(latest_only)
    except Exception:
        return jsonify({"ok": False, "error": "Prediction history could not be read."}), 500
    filename = "latest_prediction.csv" if latest_only else "prediction_history.csv"
    return Response(rows_to_csv(rows), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=" + filename})


# ---------------------------------------------------------------
# Batch prediction (CSV upload; results are not added to history)
# ---------------------------------------------------------------
@app.route("/api/batch", methods=["POST"])
def batch():
    if model is None:
        return model_unavailable_response()

    uploaded = request.files.get("file")
    if uploaded is None or uploaded.filename == "":
        return jsonify({"ok": False, "error": "Choose a CSV file first."}), 400
    if not uploaded.filename.lower().endswith(".csv"):
        return jsonify({"ok": False, "error": "Only .csv files are accepted."}), 400

    try:
        text = uploaded.read().decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(text))
        file_rows = list(reader)
    except (UnicodeDecodeError, csv.Error):
        return jsonify({"ok": False, "error": "The file could not be read as a CSV text file."}), 400

    # Column names are the same as in the AI4I dataset.
    needed_columns = helpers.FEATURE_COLUMNS
    header = reader.fieldnames or []
    missing = [name for name in needed_columns if name not in header]
    if missing:
        return jsonify({"ok": False, "error": "Missing required column(s): " + ", ".join(missing)}), 400
    if len(file_rows) == 0:
        return jsonify({"ok": False, "error": "The file has no data rows."}), 400
    if len(file_rows) > MAX_BATCH_ROWS:
        return jsonify({"ok": False, "error": "Too many rows. The limit is %d rows." % MAX_BATCH_ROWS}), 400

    # Validate each row; only valid rows are sent to the model.
    column_for_field = {"type": "Type"}
    column_for_field.update(helpers.NUMERIC_FIELDS)

    checked_rows = []
    valid_readings = []
    valid_positions = []
    for line_number, file_row in enumerate(file_rows, start=2):   # line 1 is the header
        reading = {field: file_row.get(column) for field, column in column_for_field.items()}
        values, errors, warnings = helpers.validate_reading(reading, dataset["ranges"])
        entry = {"line": line_number, "input": reading, "status": "ok",
                 "message": "", "predicted_class": "", "failure_probability": None}
        if errors:
            entry["status"] = "invalid"
            entry["message"] = " ".join(errors.values())
        else:
            if warnings:
                entry["message"] = "Outside dataset range."
            valid_readings.append(values)
            valid_positions.append(len(checked_rows))
        checked_rows.append(entry)

    if valid_readings:
        try:
            results = predict_rows(valid_readings)
        except Exception:
            return jsonify({"ok": False, "error": "Batch prediction could not be completed."}), 500
        for position, result in zip(valid_positions, results):
            checked_rows[position]["predicted_class"] = result["predicted_class"]
            checked_rows[position]["failure_probability"] = result["failure_probability"]

    return jsonify({
        "ok": True,
        "rows": checked_rows,
        "valid": len(valid_readings),
        "invalid": len(checked_rows) - len(valid_readings),
    })


@app.errorhandler(413)
def file_too_large(error):
    return jsonify({"ok": False, "error": "File is too large. The limit is 2 MB."}), 413


if __name__ == "__main__":
    start_services()
    app.run(host="0.0.0.0", port=5000, debug=False)
