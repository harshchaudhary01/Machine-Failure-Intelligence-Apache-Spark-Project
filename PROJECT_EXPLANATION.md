# Project Explanation and Viva Guide

## 1. Problem and data
Classify whether a machine failure occurs from six inputs. Dataset: UCI AI4I 2020 Predictive Maintenance (10,000 rows, 339 failures = 3.39%), a **synthetic** benchmark, not real factory telemetry.

Features: `Type` (L/M/H), Air temperature [K], Process temperature [K], Rotational speed [rpm], Torque [Nm], Tool wear [min]. Target: `Machine failure` (0 or 1). `UDI`, `Product ID` and the failure-mode columns (`TWF, HDF, PWF, OSF, RNF`) are not used: IDs carry no sensor meaning and the failure modes would leak the answer.

## 2. Training (`models/model_pipeline.py`)
1. Read the CSV with Spark, keep the 7 needed columns, drop rows with nulls.
2. Pipeline: `StringIndexer` (Type -> number) -> `VectorAssembler` (6 columns -> one `features` vector) -> `LogisticRegression` (maxIter 100).
3. `randomSplit([0.7, 0.3], seed=42)`: fit on 70%, evaluate on the unseen 30%.
4. Build the confusion matrix from test predictions, compute precision, recall and F1 for class 1, save `artifacts/metrics.json`.
5. Save the whole fitted pipeline to `artifacts/best_model`. The web app reuses it, so the preprocessing at prediction time is exactly the training preprocessing.

## 3. Charts
- A: doughnut of failure vs non-failure counts in the dataset (not app history).
- B: air vs process temperature scatter and histograms of sensors (dataset, 12 equal-width bins; the bar containing your last input is highlighted).
- C: bar chart of test-set accuracy, precision, recall, F1 (from metrics.json).
- D: confusion matrix heatmap from test predictions.
- E: rpm vs torque scatter: all 339 failures plus a fixed-seed random sample of 500 non-failures, to keep the browser light.
- F: stacked bars of Failure / No Failure predictions per hour or day from the SQLite history.

## 4. Metrics, in simple words
- Accuracy: share of all test rows predicted correctly. Misleading here because a model that always says "no failure" already scores about 96.6%.
- Precision (failure): of the machines predicted to fail, how many really failed.
- Recall (failure): of the machines that really failed, how many were caught. Important because a missed failure is the costly mistake.
- F1: balance of precision and recall.
- False positive: warned but no failure (wasted inspection). False negative: real failure missed (risky).

## 5. What-if simulator
Sends two readings to `/api/simulate`. The same saved model scores both in one Spark call and the page shows the classes, probabilities and whether the class changed. No retraining, no hardcoded outputs, and it is hypothetical: the model finds patterns in data, it does not prove cause and effect in real machines.

## 6. Probability
Logistic Regression outputs `probability = [P(no failure), P(failure)]` because the labels are 0 and 1. The class is Failure when P(failure) reaches the threshold (0.5 by default). It is a model estimate on a synthetic dataset, not a guarantee.

## 7. Limitations
- Synthetic dataset, no live sensor feed; this is not real-time monitoring.
- The model is the original unweighted Logistic Regression. With only 3.4% failures it may miss many failures (low recall). A simple improvement is a `weightCol` (class weights) in the pipeline or a tuned threshold, followed by retraining and checking recall again.
- Rule-based suggestions are generic and not engineering advice.

## 8. Likely viva questions
**Why PySpark?** MLlib pipelines keep preprocessing and model together and scale to larger data.
**Why a Pipeline?** The same indexer and assembler run in training and prediction, so there is no train/serve mismatch.
**Why a fixed seed?** So the split and the reported metrics are reproducible.
**Why recall?** Missing a real failure costs more than a false alarm, and accuracy hides that with imbalanced classes.
**How is probability read?** `row["probability"][1]` because label 1 is failure.
**Where is history stored?** `artifacts/predictions.db` (SQLite).
**Run commands:** `python models/model_pipeline.py` then `python frontend/app.py`.
