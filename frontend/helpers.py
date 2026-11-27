"""Helper functions for the Flask app (no Spark code in this file).

Sections:
1. Input validation
2. Dataset analytics (read from the CSV with the csv module)
3. Prediction history (SQLite)
4. Rule-based maintenance recommendations
"""
import csv
import math
import random
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / "data" / "ai4i2020.csv"
DB_PATH = ROOT / "artifacts" / "predictions.db"

# Column names exactly as the trained pipeline expects them.
FEATURE_COLUMNS = [
    "Type",
    "Air temperature [K]",
    "Process temperature [K]",
    "Rotational speed [rpm]",
    "Torque [Nm]",
    "Tool wear [min]",
]

# Short names used by the web form / JSON  ->  dataset column name.
NUMERIC_FIELDS = {
    "air": "Air temperature [K]",
    "process": "Process temperature [K]",
    "rpm": "Rotational speed [rpm]",
    "torque": "Torque [Nm]",
    "wear": "Tool wear [min]",
}

FIELD_LABELS = {
    "type": "Machine type",
    "air": "Air temperature (K)",
    "process": "Process temperature (K)",
    "rpm": "Rotational speed (rpm)",
    "torque": "Torque (Nm)",
    "wear": "Tool wear (min)",
}


# ---------------------------------------------------------------
# 1. Input validation
# ---------------------------------------------------------------
def validate_reading(data, ranges):
    """Check one machine reading.

    Returns (clean_values, errors, warnings).
    - errors: problems that stop the prediction (missing, not a number, impossible value).
    - warnings: values that are valid but outside the range seen in the dataset.
    """
    clean = {}
    errors = {}
    warnings = []

    if not isinstance(data, dict):
        return clean, {"form": "Request must contain the six machine readings."}, warnings

    machine_type = str(data.get("type", "")).strip().upper()
    if machine_type not in ("L", "M", "H"):
        errors["type"] = "Choose a machine type: L, M or H."
    else:
        clean["type"] = machine_type

    for field in NUMERIC_FIELDS:
        raw_value = data.get(field)
        if raw_value is None or str(raw_value).strip() == "":
            errors[field] = FIELD_LABELS[field] + " is required."
            continue
        try:
            value = float(raw_value)
        except (ValueError, TypeError):
            errors[field] = FIELD_LABELS[field] + " must be a number."
            continue
        if not math.isfinite(value):
            errors[field] = FIELD_LABELS[field] + " must be a finite number."
            continue
        # Physically impossible values are rejected.
        if field in ("air", "process", "rpm") and value <= 0:
            errors[field] = FIELD_LABELS[field] + " must be greater than 0."
            continue
        if field in ("torque", "wear") and value < 0:
            errors[field] = FIELD_LABELS[field] + " cannot be negative."
            continue
        clean[field] = value

        # Values outside the dataset range are allowed, but the user is told.
        low = ranges[field]["min"]
        high = ranges[field]["max"]
        if value < low or value > high:
            warnings.append(
                "%s = %g is outside the range seen in the dataset (%g to %g). "
                "The model is extrapolating, so check the measurement."
                % (FIELD_LABELS[field], value, low, high)
            )

    return clean, errors, warnings


# ---------------------------------------------------------------
# 2. Dataset analytics
# ---------------------------------------------------------------
def percentile(sorted_values, fraction):
    """Simple percentile of an already sorted list (fraction between 0 and 1)."""
    index = int(round(fraction * (len(sorted_values) - 1)))
    return sorted_values[index]


def load_dataset():
    """Read the CSV once and prepare everything the analytics charts need."""
    rows = []
    with open(DATA_PATH, newline="", encoding="utf-8-sig") as file:
        for record in csv.DictReader(file):
            rows.append(record)

    columns = {}
    for field, column_name in NUMERIC_FIELDS.items():
        columns[field] = sorted(float(record[column_name]) for record in rows)

    ranges = {}
    for field in NUMERIC_FIELDS:
        ranges[field] = {"min": columns[field][0], "max": columns[field][-1]}

    failure_count = sum(1 for record in rows if int(record["Machine failure"]) == 1)

    # Equal-width histograms (12 bins) for each numeric sensor.
    histograms = {}
    for field in NUMERIC_FIELDS:
        low = ranges[field]["min"]
        high = ranges[field]["max"]
        bins = 12
        width = (high - low) / bins
        counts = [0] * bins
        for value in columns[field]:
            position = int((value - low) / width) if width > 0 else 0
            counts[min(position, bins - 1)] += 1
        histograms[field] = {
            "edges": [round(low + width * i, 2) for i in range(bins + 1)],
            "counts": counts,
        }

    # Scatter sample: every failure row + a fixed-seed sample of non-failure rows.
    failures = [r for r in rows if int(r["Machine failure"]) == 1]
    non_failures = [r for r in rows if int(r["Machine failure"]) == 0]
    sample_non_failures = random.Random(42).sample(non_failures, 500)

    def to_point(record):
        point = {}
        for field, column_name in NUMERIC_FIELDS.items():
            point[field] = float(record[column_name])
        return point

    sample = {
        "failure": [to_point(r) for r in failures],
        "no_failure": [to_point(r) for r in sample_non_failures],
    }

    # Preset examples are calculated from the dataset (no invented numbers).
    median = {field: percentile(columns[field], 0.5) for field in NUMERIC_FIELDS}
    presets = [
        {
            "name": "Typical operating example",
            "note": "Median value of every sensor in the dataset.",
            "values": dict(type="L", **median),
        },
        {
            "name": "Higher tool wear",
            "note": "Typical readings, but tool wear at the 95th percentile.",
            "values": dict(type="L", **dict(median, wear=percentile(columns["wear"], 0.95))),
        },
        {
            "name": "Higher torque",
            "note": "Typical readings, but torque at the 95th percentile.",
            "values": dict(type="L", **dict(median, torque=percentile(columns["torque"], 0.95))),
        },
        {
            "name": "Low speed, high torque",
            "note": "Speed at the 5th percentile and torque at the 95th percentile.",
            "values": dict(
                type="L",
                **dict(median, rpm=percentile(columns["rpm"], 0.05), torque=percentile(columns["torque"], 0.95))
            ),
        },
    ]

    return {
        "total": len(rows),
        "failure": failure_count,
        "no_failure": len(rows) - failure_count,
        "ranges": ranges,
        "histograms": histograms,
        "sample": sample,
        "presets": presets,
    }


# ---------------------------------------------------------------
# 3. Prediction history (SQLite)
# ---------------------------------------------------------------
def get_connection():
    connection = sqlite3.connect(str(DB_PATH))
    connection.row_factory = sqlite3.Row
    return connection


def init_history():
    """Create the history table. A corrupted database file is moved aside, not deleted."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    try:
        connection = get_connection()
        connection.execute(
            """CREATE TABLE IF NOT EXISTS predictions (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   timestamp TEXT NOT NULL,
                   machine_type TEXT NOT NULL,
                   air_temperature REAL NOT NULL,
                   process_temperature REAL NOT NULL,
                   rotational_speed REAL NOT NULL,
                   torque REAL NOT NULL,
                   tool_wear REAL NOT NULL,
                   predicted_class TEXT NOT NULL,
                   failure_probability REAL
               )"""
        )
        connection.execute("SELECT COUNT(*) FROM predictions").fetchone()
        connection.commit()
        connection.close()
        return True
    except sqlite3.DatabaseError:
        backup_path = DB_PATH.with_suffix(".corrupt")
        try:
            DB_PATH.replace(backup_path)
        except OSError:
            return False
        return init_history()


def save_prediction(values, predicted_class, failure_probability):
    """Store one completed prediction and return its id and timestamp."""
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    connection = get_connection()
    cursor = connection.execute(
        """INSERT INTO predictions
           (timestamp, machine_type, air_temperature, process_temperature,
            rotational_speed, torque, tool_wear, predicted_class, failure_probability)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (timestamp, values["type"], values["air"], values["process"],
         values["rpm"], values["torque"], values["wear"],
         predicted_class, failure_probability),
    )
    connection.commit()
    new_id = cursor.lastrowid
    connection.close()
    return new_id, timestamp


def history_counts():
    connection = get_connection()
    total = connection.execute("SELECT COUNT(*) FROM predictions").fetchone()[0]
    failures = connection.execute(
        "SELECT COUNT(*) FROM predictions WHERE predicted_class = 'Failure'").fetchone()[0]
    connection.close()
    return {"total": total, "failure": failures, "no_failure": total - failures}


def query_history(search, predicted_class, sort_order, page, per_page):
    """Return one page of history rows (search + filter + sort + pagination)."""
    where = []
    params = []
    if predicted_class in ("Failure", "No Failure"):
        where.append("predicted_class = ?")
        params.append(predicted_class)
    if search:
        where.append("(CAST(id AS TEXT) LIKE ? OR timestamp LIKE ? OR machine_type LIKE ? "
                     "OR predicted_class LIKE ?)")
        like = "%" + search + "%"
        params.extend([like, like, like, like])
    where_sql = (" WHERE " + " AND ".join(where)) if where else ""
    order_sql = "ASC" if sort_order == "asc" else "DESC"

    connection = get_connection()
    total = connection.execute("SELECT COUNT(*) FROM predictions" + where_sql, params).fetchone()[0]
    rows = connection.execute(
        "SELECT * FROM predictions" + where_sql +
        " ORDER BY timestamp " + order_sql + ", id " + order_sql + " LIMIT ? OFFSET ?",
        params + [per_page, (page - 1) * per_page],
    ).fetchall()
    connection.close()
    return total, [dict(row) for row in rows]


def all_history_rows(latest_only=False):
    connection = get_connection()
    if latest_only:
        rows = connection.execute("SELECT * FROM predictions ORDER BY id DESC LIMIT 1").fetchall()
    else:
        rows = connection.execute("SELECT * FROM predictions ORDER BY id ASC").fetchall()
    connection.close()
    return [dict(row) for row in rows]


def clear_history():
    connection = get_connection()
    connection.execute("DELETE FROM predictions")
    connection.commit()
    connection.close()


def history_over_time():
    """Count Failure / No Failure predictions per hour (or per day when the history is long)."""
    connection = get_connection()
    rows = connection.execute("SELECT timestamp, predicted_class FROM predictions ORDER BY timestamp").fetchall()
    connection.close()
    if not rows:
        return {"labels": [], "failure": [], "no_failure": [], "bucket": "hour"}

    first = datetime.strptime(rows[0]["timestamp"], "%Y-%m-%dT%H:%M:%SZ")
    last = datetime.strptime(rows[-1]["timestamp"], "%Y-%m-%dT%H:%M:%SZ")
    use_days = (last - first).days >= 2
    cut = 10 if use_days else 13   # characters of "YYYY-MM-DDTHH" kept for the bucket label

    buckets = {}
    for row in rows:
        label = row["timestamp"][:cut]
        if label not in buckets:
            buckets[label] = {"failure": 0, "no_failure": 0}
        if row["predicted_class"] == "Failure":
            buckets[label]["failure"] += 1
        else:
            buckets[label]["no_failure"] += 1

    labels = sorted(buckets)
    return {
        "labels": [label.replace("T", " ") + (":00" if not use_days else "") for label in labels],
        "failure": [buckets[label]["failure"] for label in labels],
        "no_failure": [buckets[label]["no_failure"] for label in labels],
        "bucket": "day" if use_days else "hour",
    }


# ---------------------------------------------------------------
# 4. Rule-based maintenance recommendations
# ---------------------------------------------------------------
def build_recommendations(predicted_class, warnings):
    """Simple if/else suggestions. These are NOT produced by a second model."""
    tips = []
    if predicted_class == "Failure":
        tips.append("Verify the sensor readings that were entered.")
        tips.append("Arrange an inspection of the machine by a qualified technician.")
    else:
        tips.append("Continue normal monitoring.")
        tips.append("Follow the regular maintenance schedule.")
    if warnings:
        tips.append("Some readings are outside the dataset range: check the measurement "
                    "and the equipment documentation.")
    return tips
