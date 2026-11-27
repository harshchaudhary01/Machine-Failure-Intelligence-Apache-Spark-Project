// Machina dashboard script (plain JavaScript, no framework).
// Every number shown here comes from a Flask endpoint; nothing is hardcoded.

const BLUE = "#4263eb";
const RED = "#c83d52";
const GREEN = "#168765";
const GREY = "#c3cbd8";

// The six model inputs. key = JSON field name used by the Flask API.
const FIELDS = [
  { key: "type", label: "Machine type", unit: "CATEGORY", hint: "L, M or H product quality." },
  { key: "air", label: "Air temperature", unit: "KELVIN (K)", hint: "Ambient air temperature.", step: "0.1" },
  { key: "process", label: "Process temperature", unit: "KELVIN (K)", hint: "Temperature during operation.", step: "0.1" },
  { key: "rpm", label: "Rotational speed", unit: "RPM", hint: "Rotations per minute.", step: "1" },
  { key: "torque", label: "Torque", unit: "NEWTON-METRE (Nm)", hint: "Rotational force on the shaft.", step: "0.1" },
  { key: "wear", label: "Tool wear", unit: "MINUTES", hint: "Accumulated tool usage time.", step: "1" },
];
const SENSORS = FIELDS.filter(f => f.key !== "type");
const SHORT_UNIT = { air: "K", process: "K", rpm: "rpm", torque: "Nm", wear: "min" };

let ranges = null;        // dataset min/max for each sensor
let presets = [];         // sample presets from the backend
let lastInput = null;     // readings of the last successful prediction
let lastBatchRows = [];   // rows of the last batch result
let charts = {};          // Chart.js objects by canvas id
let historyPage = 1;

// ---------- small helpers ----------
function $(id) { return document.getElementById(id); }

function esc(text) {
  return String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function num(value, digits) {
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: digits === undefined ? 1 : digits });
}

function pct(value) { return (value * 100).toFixed(1) + "%"; }

async function getJson(url, options) {
  // Returns {status, data}. Network problems become a friendly message.
  try {
    const response = await fetch(url, options);
    const data = await response.json();
    return { status: response.status, data: data };
  } catch (error) {
    return { status: 0, data: { ok: false, error: "Could not reach the server. Is the Flask app running?" } };
  }
}

function showNotice(id, message) {
  const box = $(id);
  if (message) { box.textContent = message; box.classList.remove("hidden"); }
  else { box.classList.add("hidden"); }
}

function drawChart(canvasId, config) {
  // Destroys the old chart (if any) and draws a new one.
  if (typeof Chart === "undefined") {
    const box = $(canvasId).parentElement;
    box.innerHTML = '<div class="notice">Chart.js could not be loaded (internet needed for the CDN, or see README: Offline charts).</div>';
    return;
  }
  if (charts[canvasId]) { charts[canvasId].destroy(); }
  config.options = config.options || {};
  config.options.responsive = true;
  config.options.maintainAspectRatio = false;
  charts[canvasId] = new Chart($(canvasId), config);
}

function axisTitle(text) { return { display: true, text: text, color: "#748198", font: { size: 11 } }; }

// ---------- form building ----------
function buildFields(containerId, prefix, showHints) {
  let html = "";
  for (const f of FIELDS) {
    html += '<div class="field"><label for="' + prefix + f.key + '">' + f.label + ' <span class="unit">' + f.unit + '</span></label>';
    if (f.key === "type") {
      html += '<select id="' + prefix + 'type"><option value="L">L — Low quality</option><option value="M">M — Medium quality</option><option value="H">H — High quality</option></select>';
    } else {
      html += '<input id="' + prefix + f.key + '" type="number" step="' + f.step + '" inputmode="decimal">';
    }
    if (showHints) { html += '<div class="field-hint" id="' + prefix + f.key + '-hint">' + f.hint + '</div>'; }
    html += '<div class="field-error" id="' + prefix + f.key + '-error"></div></div>';
  }
  $(containerId).innerHTML = html;
}

function readFields(prefix) {
  const values = {};
  for (const f of FIELDS) { values[f.key] = $(prefix + f.key).value; }
  return values;
}

function setFields(prefix, values) {
  for (const f of FIELDS) { $(prefix + f.key).value = values[f.key]; }
}

function showFieldErrors(prefix, errors) {
  for (const f of FIELDS) {
    const message = errors && errors[f.key] ? errors[f.key] : "";
    $(prefix + f.key + "-error").textContent = message;
    $(prefix + f.key).classList.toggle("invalid", message !== "");
  }
}

function setRangeHints(prefix) {
  if (!ranges) return;
  for (const f of SENSORS) {
    const hint = $(prefix + f.key + "-hint");
    if (hint) hint.textContent = f.hint + " Dataset range: " + num(ranges[f.key].min) + " to " + num(ranges[f.key].max) + " " + SHORT_UNIT[f.key] + ".";
  }
}

// ---------- navigation (one section visible at a time) ----------
const loaders = {
  overview: loadOverview,
  analytics: loadAnalytics,
  history: loadHistoryPage,
  performance: loadPerformance,
};

function showSection() {
  let name = location.hash.replace("#", "");
  if (!$(name) || !document.querySelector('.page#' + name)) { name = "overview"; }
  document.querySelectorAll(".page").forEach(p => p.classList.toggle("active", p.id === name));
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("active", a.dataset.section === name));
  const link = document.querySelector('#nav a[data-section="' + name + '"]');
  $("crumb").textContent = link ? link.textContent.trim() : "Overview";
  window.scrollTo(0, 0);
  if (loaders[name]) { loaders[name](); }
}

// ---------- overview ----------
async function loadOverview() {
  const { data } = await getJson("/api/overview");
  if (!data.ok) {
    $("status-text").textContent = "Server unavailable";
    $("status-dot").className = "status-dot error";
    $("ov-status").textContent = "Unavailable";
    $("ov-status-note").textContent = data.error;
    return;
  }
  $("ov-total").textContent = data.counts.total;
  $("ov-failure").textContent = data.counts.failure;
  $("ov-nofailure").textContent = data.counts.no_failure;
  $("ov-model").textContent = data.model_type;
  if (data.model_ready) {
    $("ov-status").textContent = "Ready";
    $("ov-status-note").textContent = "Saved pipeline loaded successfully";
    $("status-text").textContent = "Model ready";
    $("status-dot").className = "status-dot ready";
  } else {
    $("ov-status").textContent = "Not available";
    $("ov-status-note").textContent = data.model_message || "Model not loaded";
    $("status-text").textContent = "Model not loaded";
    $("status-dot").className = "status-dot error";
  }
  if (!data.history_ok) { $("ov-status-note").textContent += " (history database unreadable)"; }

  if (ranges === null) {
    ranges = data.ranges;
    presets = data.presets;
    setRangeHints("p-");
    setRangeHints("o-");
    setRangeHints("m-");
    buildPresetButtons();
    // Start both forms from the first preset (typical example) so they are never empty.
    if (presets.length > 0) { setFields("p-", presets[0].values); setFields("o-", presets[0].values); setFields("m-", presets[0].values); }
  }
}

function buildPresetButtons() {
  const row = $("preset-row");
  row.innerHTML = "";
  presets.forEach((preset, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chip";
    button.textContent = preset.name;
    button.title = preset.note;
    button.addEventListener("click", () => { setFields("p-", presets[index].values); showFieldErrors("p-", {}); showNotice("predict-error", ""); });
    row.appendChild(button);
  });
}

// ---------- single prediction ----------
function rangePosition(key, value) {
  const low = ranges[key].min, high = ranges[key].max;
  const raw = (value - low) / (high - low);
  return { percent: Math.max(0, Math.min(1, raw)) * 100, outside: value < low || value > high };
}

function renderResult(r) {
  const isFailure = r.predicted_class === "Failure";
  let html = '<div class="result-card ' + (isFailure ? "failure" : "safe") + '">';
  html += '<div class="result-label">Prediction result</div>';
  html += '<h3 class="result-heading">' + (isFailure ? "Potential machine failure predicted" : "No failure predicted") + '</h3>';
  html += '<p class="result-text">' + (isFailure
    ? "The model classified these readings as a failure case."
    : "The model classified these readings as a non-failure case. This does not guarantee that the machine is safe.") + '</p>';

  if (r.failure_probability !== null && r.failure_probability !== undefined) {
    const p = r.failure_probability;
    html += '<div class="prob-wrap"><div class="prob-top"><span>Estimated failure probability</span><span>' + pct(p) + '</span></div>';
    html += '<div class="prob-bar"><div class="prob-fill ' + (isFailure ? "high" : "") + '" style="width:' + (p * 100).toFixed(1) + '%"></div>';
    html += '<div class="prob-mark" style="left:' + (r.threshold * 100) + '%" title="Decision threshold"></div></div>';
    html += '<div class="prob-caption">The black marker is the model\'s decision threshold (' + pct(r.threshold) + '). The model predicts Failure when the estimated probability reaches it. This is a model estimate, not a guarantee of real-world behaviour.</div></div>';
  }
  html += '</div>';

  if (r.warnings && r.warnings.length > 0) {
    html += '<div class="notice warn"><strong>Outside dataset range</strong><br>' + r.warnings.map(esc).join("<br>") + '<br>These values are not necessarily unsafe, but the model has not seen similar data.</div>';
  }

  html += '<div class="kv">';
  html += '<div>Time<strong>' + esc(new Date(r.timestamp).toLocaleString()) + '</strong></div>';
  html += '<div>Record ID<strong>#' + r.id + '</strong></div>';
  html += '<div>Machine type<strong>' + esc(r.values.type) + '</strong></div>';
  html += '<div>Air temperature<strong>' + num(r.values.air) + ' K</strong></div>';
  html += '<div>Process temperature<strong>' + num(r.values.process) + ' K</strong></div>';
  html += '<div>Rotational speed<strong>' + num(r.values.rpm) + ' rpm</strong></div>';
  html += '<div>Torque<strong>' + num(r.values.torque) + ' Nm</strong></div>';
  html += '<div>Tool wear<strong>' + num(r.values.wear) + ' min</strong></div></div>';

  html += '<div class="reco"><h4>Maintenance suggestions</h4><div class="tag">Rule-based suggestions, not produced by a model. They do not identify a failed component or estimate remaining life.</div><ul>';
  html += r.recommendations.map(t => "<li>" + esc(t) + "</li>").join("");
  html += '</ul></div>';
  html += '<div class="button-row" style="margin-top:14px"><a class="btn" href="/api/history/export.csv?latest=1">Export this prediction (CSV)</a></div>';
  html += '<p class="disclaimer">This result is an estimate from an educational model trained on a synthetic dataset. It must not be used as the sole basis for industrial safety decisions.</p>';
  $("result-area").innerHTML = html;
}

async function submitPrediction(event) {
  event.preventDefault();
  showNotice("predict-error", "");
  showFieldErrors("p-", {});
  const button = $("predict-btn");
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span>Running model…';
  $("result-area").innerHTML = '<div class="loading">Running the saved PySpark model…</div>';

  const { data } = await getJson("/api/predict", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(readFields("p-")),
  });

  button.disabled = false;
  button.innerHTML = 'Analyze machine condition <span>→</span>';
  if (!data.ok) {
    $("result-area").innerHTML = '<div class="empty-state"><div class="empty-icon">⌁</div><h3>No prediction made</h3><p>' + esc(data.error || "Something went wrong.") + '</p></div>';
    showFieldErrors("p-", data.errors);   // entered values stay in the form
    showNotice("predict-error", data.error);
    return;
  }
  lastInput = data.values;
  renderResult(data);
}

// ---------- sensor analytics ----------
function renderCurrentInput() {
  const box = $("current-input");
  if (!lastInput || !ranges) {
    box.innerHTML = '<div class="notice" style="grid-column:1/-1;margin:0">No prediction yet in this session. Make a prediction to see your readings placed inside the dataset ranges.</div>';
    return;
  }
  let html = "";
  for (const f of SENSORS) {
    const pos = rangePosition(f.key, lastInput[f.key]);
    html += '<div class="gauge"><div class="name">' + f.label + '</div><div class="val">' + num(lastInput[f.key]) + " " + SHORT_UNIT[f.key] + '</div>';
    html += '<div class="track"><div class="dot ' + (pos.outside ? "out" : "") + '" style="left:' + pos.percent + '%" title="' + (pos.outside ? "Outside dataset range" : "Inside dataset range") + '"></div></div>';
    html += '<div class="range"><span>' + num(ranges[f.key].min) + '</span><span>' + num(ranges[f.key].max) + '</span></div></div>';
  }
  box.innerHTML = html;
}

function histogramChart(canvasId, hist, key, title) {
  const labels = [];
  const colors = [];
  for (let i = 0; i < hist.counts.length; i++) {
    labels.push(num(hist.edges[i]) + "–" + num(hist.edges[i + 1]));
    // Highlight the bar that contains the last prediction input.
    let inBin = false;
    if (lastInput) {
      const v = Number(lastInput[key]);
      inBin = v >= hist.edges[i] && (v < hist.edges[i + 1] || (i === hist.counts.length - 1 && v <= hist.edges[i + 1]));
    }
    colors.push(inBin ? BLUE : "#c9d3f5");
  }
  drawChart(canvasId, {
    type: "bar",
    data: { labels: labels, datasets: [{ label: "Dataset records", data: hist.counts, backgroundColor: colors, borderRadius: 4 }] },
    options: {
      plugins: {
        legend: { display: false },
        title: { display: true, text: title + (lastInput ? " (blue bar = your last input)" : ""), color: "#34425a", font: { size: 11 } },
        tooltip: { callbacks: { title: items => items[0].label + " " + SHORT_UNIT[key], label: item => item.parsed.y + " records" } },
      },
      scales: { x: { title: axisTitle(title), ticks: { maxRotation: 60, font: { size: 9 } } }, y: { title: axisTitle("Number of records"), beginAtZero: true } },
    },
  });
}

function scatterChart(canvasId, sample, xKey, yKey, xTitle, yTitle) {
  const toPoints = list => list.map(p => ({ x: p[xKey], y: p[yKey] }));
  const datasets = [
    { label: "No failure (sample)", data: toPoints(sample.no_failure), backgroundColor: "#4263eb55", pointRadius: 2.5 },
    { label: "Failure", data: toPoints(sample.failure), backgroundColor: "#c83d52cc", pointRadius: 3.5 },
  ];
  if (lastInput) {
    datasets.push({ label: "Your last input", data: [{ x: Number(lastInput[xKey]), y: Number(lastInput[yKey]) }], backgroundColor: "#f59f00", borderColor: "#18243b", borderWidth: 2, pointRadius: 8, pointStyle: "rectRot" });
  }
  drawChart(canvasId, {
    type: "scatter",
    data: { datasets: datasets },
    options: {
      plugins: { tooltip: { callbacks: { label: item => item.dataset.label + ": " + xTitle.split(" (")[0] + " " + num(item.parsed.x) + " " + SHORT_UNIT[xKey] + ", " + yTitle.split(" (")[0] + " " + num(item.parsed.y) + " " + SHORT_UNIT[yKey] } } },
      scales: { x: { title: axisTitle(xTitle) }, y: { title: axisTitle(yTitle) } },
    },
  });
}

async function loadAnalytics() {
  renderCurrentInput();
  const [dist, hist, sample] = await Promise.all([
    getJson("/api/analytics/distribution"), getJson("/api/analytics/histograms"), getJson("/api/analytics/sample"),
  ]);

  if (dist.data.ok) {
    const d = dist.data;
    drawChart("chart-distribution", {
      type: "doughnut",
      data: { labels: ["No failure", "Failure"], datasets: [{ data: [d.no_failure, d.failure], backgroundColor: ["#9db0f7", RED], borderWidth: 2, borderColor: "#fff" }] },
      options: {
        plugins: {
          legend: { position: "bottom" },
          tooltip: { callbacks: { label: item => item.label + ": " + item.parsed.toLocaleString() + " records (" + pct(item.parsed / d.total) + ")" } },
        },
      },
    });
    $("note-distribution").textContent = "Dataset total: " + d.total.toLocaleString() + " records; failures are " + pct(d.failure / d.total) + " of them (class imbalance).";
  } else { $("note-distribution").textContent = dist.data.error || "Could not load data."; }

  if (hist.data.ok) {
    const h = hist.data.histograms;
    histogramChart("chart-hist-rpm", h.rpm, "rpm", "Rotational speed (rpm)");
    histogramChart("chart-hist-torque", h.torque, "torque", "Torque (Nm)");
    histogramChart("chart-hist-wear", h.wear, "wear", "Tool wear (min)");
    histogramChart("chart-hist-air", h.air, "air", "Air temperature (K)");
    histogramChart("chart-hist-process", h.process, "process", "Process temperature (K)");
  }

  if (sample.data.ok) {
    scatterChart("chart-scatter", sample.data, "rpm", "torque", "Rotational speed (rpm)", "Torque (Nm)");
    scatterChart("chart-temps", sample.data, "air", "process", "Air temperature (K)", "Process temperature (K)");
    $("note-scatter").textContent = sample.data.note;
  }
}

// ---------- what-if simulator ----------
function sensorTable(values) {
  return '<div class="kv"><div>Machine type<strong>' + esc(values.type) + '</strong></div>' + SENSORS.map(f =>
    '<div>' + f.label + '<strong>' + num(values[f.key]) + " " + SHORT_UNIT[f.key] + '</strong></div>').join("") + '</div>';
}

function simCard(title, scenario) {
  const isFailure = scenario.predicted_class === "Failure";
  let html = '<div class="panel"><div class="panel-body"><div class="result-card ' + (isFailure ? "failure" : "safe") + '">';
  html += '<div class="result-label">' + title + '</div><h3 class="result-heading">' + (isFailure ? "Failure" : "No Failure") + '</h3>';
  html += '<p class="result-text">Estimated failure probability: <strong>' + pct(scenario.failure_probability) + '</strong></p></div>';
  html += sensorTable(scenario.values);
  if (scenario.warnings.length > 0) { html += '<div class="notice warn">' + scenario.warnings.map(esc).join("<br>") + '</div>'; }
  html += '</div></div>';
  return html;
}

async function runSimulation() {
  showNotice("sim-error", "");
  showFieldErrors("o-", {});
  showFieldErrors("m-", {});
  const button = $("sim-run");
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span>Running…';
  $("sim-result").innerHTML = '<div class="loading">Running the saved model on both scenarios…</div>';

  const { data } = await getJson("/api/simulate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ original: readFields("o-"), modified: readFields("m-") }),
  });
  button.disabled = false;
  button.textContent = "Run Simulation";

  if (!data.ok) {
    $("sim-result").innerHTML = "";
    showNotice("sim-error", data.error || "Simulation failed.");
    showFieldErrors("o-", data.original_errors);
    showFieldErrors("m-", data.modified_errors);
    return;
  }
  let html = '<div class="compare">' + simCard("Original model prediction", data.original) + simCard("New model prediction (hypothetical)", data.modified) + '</div>';
  if (data.class_changed) {
    html += '<div class="verdict changed">The predicted class changed: ' + esc(data.original.predicted_class) + ' → ' + esc(data.modified.predicted_class) + '.</div>';
  } else {
    html += '<div class="verdict same">The predicted class did not change (' + esc(data.original.predicted_class) + '). Failure probability: ' + pct(data.original.failure_probability) + ' → ' + pct(data.modified.failure_probability) + '.</div>';
  }
  html += '<p class="disclaimer">Hypothetical scenario. The model only describes patterns in the training data; changing a reading here does not mean real machinery would fail or stay safe. Simulations are not saved to history.</p>';
  $("sim-result").innerHTML = html;
}

// ---------- prediction history ----------
async function loadHistoryPage() {
  // Graph F
  const chart = await getJson("/api/history/chart");
  if (chart.data.ok && chart.data.labels.length > 0) {
    $("history-chart-empty").classList.add("hidden");
    $("chart-history").parentElement.classList.remove("hidden");
    drawChart("chart-history", {
      type: "bar",
      data: { labels: chart.data.labels, datasets: [
        { label: "No failure", data: chart.data.no_failure, backgroundColor: "#9db0f7", borderRadius: 4 },
        { label: "Failure", data: chart.data.failure, backgroundColor: RED, borderRadius: 4 },
      ] },
      options: { scales: { x: { stacked: true, title: axisTitle("Time (UTC, per " + chart.data.bucket + ")") }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, title: axisTitle("Predictions") } } },
    });
  } else {
    if (charts["chart-history"]) { charts["chart-history"].destroy(); delete charts["chart-history"]; }
    $("chart-history").parentElement.classList.add("hidden");
    $("history-chart-empty").classList.remove("hidden");
  }

  // Table
  const params = new URLSearchParams({ q: $("history-search").value, class: $("history-filter").value, sort: $("history-sort").value, page: historyPage });
  const { data } = await getJson("/api/history?" + params.toString());
  const body = document.querySelector("#history-table tbody");
  body.innerHTML = "";
  if (!data.ok) {
    showNotice("history-error", data.error);
    $("history-empty").classList.add("hidden");
    return;
  }
  showNotice("history-error", "");
  $("history-count").textContent = data.total + " matching record" + (data.total === 1 ? "" : "s");
  $("history-empty").classList.toggle("hidden", data.rows.length > 0);
  $("history-table").parentElement.classList.toggle("hidden", data.rows.length === 0);

  for (const row of data.rows) {
    const isFailure = row.predicted_class === "Failure";
    const probability = row.failure_probability === null ? "–" : pct(row.failure_probability);
    body.insertAdjacentHTML("beforeend",
      "<tr><td>#" + row.id + "</td><td>" + esc(new Date(row.timestamp).toLocaleString()) + "</td><td>" + esc(row.machine_type) + "</td><td>" +
      num(row.air_temperature) + "</td><td>" + num(row.process_temperature) + "</td><td>" + num(row.rotational_speed) + "</td><td>" +
      num(row.torque) + "</td><td>" + num(row.tool_wear) + '</td><td><span class="badge ' + (isFailure ? "failure" : "safe") + '">' +
      esc(row.predicted_class) + "</span></td><td>" + probability + "</td></tr>");
  }
  const pages = Math.max(1, Math.ceil(data.total / data.per_page));
  $("page-info").textContent = "Page " + data.page + " of " + pages;
  $("page-prev").disabled = data.page <= 1;
  $("page-next").disabled = data.page >= pages;
}

async function clearHistory() {
  if (!confirm("Delete ALL saved predictions? This cannot be undone.")) return;
  const { data } = await getJson("/api/history/clear", { method: "POST" });
  if (!data.ok) { showNotice("history-error", data.error); return; }
  historyPage = 1;
  loadHistoryPage();
}

// ---------- model performance ----------
async function loadPerformance() {
  const { data } = await getJson("/api/model/metrics");
  if (!data.ok) {
    $("perf-content").classList.add("hidden");
    showNotice("perf-empty", data.error);
    return;
  }
  showNotice("perf-empty", "");
  $("perf-content").classList.remove("hidden");
  const m = data.metrics;
  $("m-accuracy").textContent = pct(m.accuracy);
  $("m-baseline").textContent = "A model that always says “no failure” would score " + pct(m.always_no_failure_accuracy) + ".";
  $("m-precision").textContent = pct(m.precision);
  $("m-recall").textContent = pct(m.recall);
  $("m-f1").textContent = pct(m.f1_score);
  $("m-records").textContent = m.test_records.toLocaleString() + " test records (" + m.test_failure_records + " real failures)";

  // Graph C
  drawChart("chart-metrics", {
    type: "bar",
    data: { labels: ["Accuracy", "Precision", "Recall", "F1-score"], datasets: [{ label: "Test-set metric", data: [m.accuracy, m.precision, m.recall, m.f1_score].map(v => v * 100), backgroundColor: [BLUE, "#7d93f2", GREEN, "#9db0f7"], borderRadius: 6 }] },
    options: {
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: item => item.label + ": " + item.parsed.y.toFixed(1) + "%" } } },
      scales: { y: { min: 0, max: 100, title: axisTitle("Percent (%) on held-out test data") }, x: { title: axisTitle("Failure = positive class") } },
    },
  });

  // Graph D (HTML grid heatmap: darker colour = larger count)
  const c = m.confusion_matrix;
  const biggest = Math.max(c.true_negative, c.false_positive, c.false_negative, c.true_positive, 1);
  function cell(count, label, good) {
    const strength = 0.12 + 0.6 * (count / biggest);
    const color = good ? "rgba(66,99,235," + strength + ")" : "rgba(200,61,82," + strength + ")";
    return '<div class="cell" style="background:' + color + '"><div class="n">' + count.toLocaleString() + '</div><div class="l">' + label + '</div></div>';
  }
  $("confusion").innerHTML = '<div class="cm"><div></div><div class="axis">Predicted: No failure</div><div class="axis">Predicted: Failure</div>' +
    '<div class="axis">Actual: No failure</div>' + cell(c.true_negative, "True negatives", true) + cell(c.false_positive, "False positives", false) +
    '<div class="axis">Actual: Failure</div>' + cell(c.false_negative, "False negatives", false) + cell(c.true_positive, "True positives", true) + '</div>';

  $("perf-explain").innerHTML =
    "<p><strong>Model:</strong> " + esc(m.model_type) + " in a PySpark pipeline (StringIndexer → VectorAssembler → LogisticRegression). Split: " + esc(m.split) + ", random seed " + m.random_seed + ". Trained on " + m.train_records.toLocaleString() + " records and evaluated on " + m.test_records.toLocaleString() + " unseen records. Trained at " + esc(m.trained_at) + ".</p>" +
    "<p><strong>Why recall matters:</strong> failures are rare in this dataset, so accuracy alone looks good even for a model that never predicts a failure. Recall shows what share of real failures the model actually catches; missed failures are usually the costly mistake.</p>" +
    "<p><strong>False positives (" + c.false_positive + "):</strong> the model warned of a failure that did not happen, which costs an unnecessary inspection. <strong>False negatives (" + c.false_negative + "):</strong> a real failure was not flagged, which is the risky case.</p>" +
    "<p>These are offline test-set results on a synthetic benchmark dataset. They are not a guarantee for any individual prediction or for real machines.</p>";
}

// ---------- batch prediction ----------
function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@]/.test(text) && isNaN(Number(text))) { text = "'" + text; }   // stop spreadsheet formulas
  return '"' + text.replace(/"/g, '""') + '"';
}

async function runBatch() {
  showNotice("batch-error", "");
  const file = $("batch-file").files[0];
  if (!file) { showNotice("batch-error", "Choose a CSV file first."); return; }
  if (file.size > 2 * 1024 * 1024) { showNotice("batch-error", "File is too large. The limit is 2 MB."); return; }

  const button = $("batch-run");
  button.disabled = true;
  button.textContent = "Running…";
  const form = new FormData();
  form.append("file", file);
  const { data } = await getJson("/api/batch", { method: "POST", body: form });
  button.disabled = false;
  button.textContent = "Run batch prediction";

  const table = $("batch-table");
  if (!data.ok) {
    showNotice("batch-error", data.error);
    table.classList.add("hidden");
    $("batch-download").classList.add("hidden");
    $("batch-summary").textContent = "";
    return;
  }
  lastBatchRows = data.rows;
  $("batch-summary").textContent = data.valid + " row(s) predicted, " + data.invalid + " row(s) skipped because of invalid values.";
  const body = table.querySelector("tbody");
  body.innerHTML = "";
  for (const row of data.rows) {
    let prediction = '<span class="badge bad">Skipped</span>';
    if (row.status === "ok") { prediction = '<span class="badge ' + (row.predicted_class === "Failure" ? "failure" : "safe") + '">' + esc(row.predicted_class) + "</span>"; }
    const probability = row.failure_probability === null ? "–" : pct(row.failure_probability);
    body.insertAdjacentHTML("beforeend", "<tr><td>" + row.line + "</td><td>" + esc(row.input.type || "") + "</td><td>" + esc(row.input.air || "") + "</td><td>" + esc(row.input.process || "") + "</td><td>" +
      esc(row.input.rpm || "") + "</td><td>" + esc(row.input.torque || "") + "</td><td>" + esc(row.input.wear || "") + "</td><td>" + prediction + "</td><td>" + probability + "</td><td>" + esc(row.message) + "</td></tr>");
  }
  table.classList.remove("hidden");
  $("batch-download").classList.remove("hidden");
}

function downloadBatch() {
  const header = ["line", "Type", "Air temperature [K]", "Process temperature [K]", "Rotational speed [rpm]", "Torque [Nm]", "Tool wear [min]", "predicted_class", "failure_probability", "status", "message"];
  const lines = [header.map(csvCell).join(",")];
  for (const row of lastBatchRows) {
    const probability = row.failure_probability === null ? "" : row.failure_probability.toFixed(6);
    lines.push([row.line, row.input.type, row.input.air, row.input.process, row.input.rpm, row.input.torque, row.input.wear, row.predicted_class, probability, row.status, row.message].map(csvCell).join(","));
  }
  const blob = new Blob([lines.join("\r\n")], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "batch_predictions.csv";
  link.click();
  URL.revokeObjectURL(link.href);
}

// ---------- start ----------
function debounce(fn, wait) {
  let timer = null;
  return function () { clearTimeout(timer); timer = setTimeout(fn, wait); };
}

document.addEventListener("DOMContentLoaded", () => {
  buildFields("predict-fields", "p-", true);
  buildFields("sim-original-fields", "o-", false);
  buildFields("sim-modified-fields", "m-", false);

  $("predict-form").addEventListener("submit", submitPrediction);
  $("sim-run").addEventListener("click", runSimulation);
  $("sim-copy").addEventListener("click", () => setFields("m-", readFields("o-")));
  $("sim-preset").addEventListener("click", () => { if (presets.length > 0) { setFields("o-", presets[0].values); setFields("m-", presets[0].values); } });

  const refreshHistory = () => { historyPage = 1; loadHistoryPage(); };
  $("history-search").addEventListener("input", debounce(refreshHistory, 300));
  $("history-filter").addEventListener("change", refreshHistory);
  $("history-sort").addEventListener("change", refreshHistory);
  $("page-prev").addEventListener("click", () => { historyPage = Math.max(1, historyPage - 1); loadHistoryPage(); });
  $("page-next").addEventListener("click", () => { historyPage += 1; loadHistoryPage(); });
  $("history-clear").addEventListener("click", clearHistory);

  $("batch-run").addEventListener("click", runBatch);
  $("batch-download").addEventListener("click", downloadBatch);

  window.addEventListener("hashchange", showSection);
  loadOverview().then(showSection);   // load ranges/presets first, then show the page
});
