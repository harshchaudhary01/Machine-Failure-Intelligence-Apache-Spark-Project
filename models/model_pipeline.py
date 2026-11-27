from pathlib import Path
import json
from datetime import datetime

from pyspark.sql import SparkSession
from pyspark.ml import Pipeline
from pyspark.ml.feature import StringIndexer, VectorAssembler
from pyspark.ml.classification import LogisticRegression
from pyspark.ml.evaluation import MulticlassClassificationEvaluator

ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / "data" / "ai4i2020.csv"
MODEL_PATH = ROOT / "artifacts" / "best_model"
METRICS_PATH = ROOT / "artifacts" / "metrics.json"

spark = SparkSession.builder.appName("MachineFailurePrediction").getOrCreate()

# Load the machine maintenance dataset.
df = spark.read.csv(str(DATA_PATH), header=True, inferSchema=True)

# Keep only the columns required for prediction.
selected_columns = [
    "Type",
    "Air temperature [K]",
    "Process temperature [K]",
    "Rotational speed [rpm]",
    "Torque [Nm]",
    "Tool wear [min]",
    "Machine failure"
]

df = df.select(*selected_columns).dropna()

# Convert machine type labels into numeric values.
type_indexer = StringIndexer(
    inputCol="Type",
    outputCol="TypeIndex",
    handleInvalid="keep"
)

# Combine the input columns into one feature vector.
vector_assembler = VectorAssembler(
    inputCols=[
        "TypeIndex",
        "Air temperature [K]",
        "Process temperature [K]",
        "Rotational speed [rpm]",
        "Torque [Nm]",
        "Tool wear [min]"
    ],
    outputCol="features"
)

# Create the Logistic Regression classifier.
logistic_regression = LogisticRegression(
    featuresCol="features",
    labelCol="Machine failure",
    maxIter=100
)

# Put preprocessing and model training into one pipeline.
pipeline = Pipeline(stages=[
    type_indexer,
    vector_assembler,
    logistic_regression
])

# Split the data into training and testing sets.
trainingData, testData = df.randomSplit([0.7, 0.3], seed=42)

# Train the model using the training data.
model = pipeline.fit(trainingData)

# Predict machine failure for the test data.
predictions = model.transform(testData)
predictions.select("Machine failure", "prediction").show(10)

# Calculate test accuracy.
evaluator = MulticlassClassificationEvaluator(
    labelCol="Machine failure",
    predictionCol="prediction",
    metricName="accuracy"
)

accuracy = evaluator.evaluate(predictions)
print("Test Accuracy = %g" % accuracy)
print("Test Error = %g" % (1.0 - accuracy))

# Build the confusion matrix on the held-out test data.
# Positive class = 1 (machine failure).
counts = predictions.groupBy("Machine failure", "prediction").count().collect()
true_negative = false_positive = false_negative = true_positive = 0
for row in counts:
    actual = int(row["Machine failure"])
    predicted = int(row["prediction"])
    if actual == 0 and predicted == 0:
        true_negative = row["count"]
    elif actual == 0 and predicted == 1:
        false_positive = row["count"]
    elif actual == 1 and predicted == 0:
        false_negative = row["count"]
    elif actual == 1 and predicted == 1:
        true_positive = row["count"]

test_records = true_negative + false_positive + false_negative + true_positive
actual_failures = true_positive + false_negative
predicted_failures = true_positive + false_positive

# Precision, recall and F1 are calculated for the failure class (label 1).
# If a denominator is 0 the metric is reported as 0.0.
precision = true_positive / predicted_failures if predicted_failures > 0 else 0.0
recall = true_positive / actual_failures if actual_failures > 0 else 0.0
f1_score = 2 * precision * recall / (precision + recall) if (precision + recall) > 0 else 0.0

# Accuracy of a model that always predicts "no failure" (shows why accuracy alone is misleading).
always_no_failure_accuracy = (true_negative + false_positive) / test_records

print("Precision (failure class) = %g" % precision)
print("Recall (failure class) = %g" % recall)
print("F1 score (failure class) = %g" % f1_score)
print("Confusion matrix: TN=%d FP=%d FN=%d TP=%d" % (true_negative, false_positive, false_negative, true_positive))

# Save the real test-set results so the dashboard can display them.
metrics = {
    "model_type": "Logistic Regression",
    "trained_at": datetime.now().isoformat(timespec="seconds"),
    "random_seed": 42,
    "split": "70% train / 30% test",
    "train_records": trainingData.count(),
    "test_records": test_records,
    "test_failure_records": actual_failures,
    "accuracy": accuracy,
    "precision": precision,
    "recall": recall,
    "f1_score": f1_score,
    "always_no_failure_accuracy": always_no_failure_accuracy,
    "confusion_matrix": {
        "true_negative": true_negative,
        "false_positive": false_positive,
        "false_negative": false_negative,
        "true_positive": true_positive
    }
}
with open(METRICS_PATH, "w", encoding="utf-8") as file:
    json.dump(metrics, file, indent=2)
print("Metrics saved at:", METRICS_PATH)

# Save the trained pipeline for the web application.
model.write().overwrite().save(str(MODEL_PATH))
print("Model saved at:", MODEL_PATH)

spark.stop()
