const state = {
  resolution: "720p",
  duration: "10s",
  clipMode: "short"
};

const CLEANABLE_STATUSES = ["completed", "merged", "skipped", "cleaned"];

const topicsInput = document.querySelector("#topicsInput");
const runButton = document.querySelector("#runButton");
const stopButton = document.querySelector("#stopButton");
const refreshButton = document.querySelector("#refreshButton");
const cleanButton = document.querySelector("#cleanButton");
const formError = document.querySelector("#formError");
const runMeta = document.querySelector("#runMeta");
const processState = document.querySelector("#processState");
const logOutput = document.querySelector("#logOutput");
const topicList = document.querySelector("#topicList");
const progressBar = document.querySelector("#progressBar");
const currentStep = document.querySelector("#currentStep");
const currentTopic = document.querySelector("#currentTopic");

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "content-type": "application/json"
    },
    ...options
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

function setSegment(group, value) {
  state[group] = value;
  document.querySelectorAll(`.segmented[data-group="${group}"] button`).forEach((button) => {
    button.classList.toggle("active", button.dataset.value === value);
  });
}

function initSegments() {
  document.querySelectorAll(".segmented button").forEach((button) => {
    button.addEventListener("click", () => {
      setSegment(button.closest(".segmented").dataset.group, button.dataset.value);
    });
  });
}

function topicLines() {
  return topicsInput.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function setMessage(message, type = "error") {
  formError.textContent = message;
  formError.classList.toggle("success", type === "success");
}

function renderTotals(batch) {
  const totals = batch?.totals || {};
  const completed = Number(totals.completed || 0)
    + Number(totals.skipped || 0);
  document.querySelector("#pendingCount").textContent = totals.pending || 0;
  document.querySelector("#runningCount").textContent = totals.running || 0;
  document.querySelector("#doneCount").textContent = completed;
  document.querySelector("#failedCount").textContent = totals.failed || 0;

  const total = batch?.topic_count || 0;
  const finished = completed + Number(totals.failed || 0);
  progressBar.style.width = total > 0 ? `${Math.round((finished / total) * 100)}%` : "0%";
}

function renderTopics(batch) {
  topicList.innerHTML = "";
  const topics = batch?.topics || [];
  for (const topic of topics) {
    const row = document.createElement("div");
    row.className = "topic-row";

    const index = document.createElement("span");
    index.textContent = String(topic.topic_index).padStart(2, "0");

    const title = document.createElement("span");
    title.className = "topic-title";
    title.textContent = topic.topic_preview || "-";

    const badge = document.createElement("span");
    badge.className = `badge ${topic.status || "pending"}`;
    badge.textContent = topic.status || "pending";

    row.append(index, title, badge);
    topicList.append(row);
  }
}

function renderStatus(status) {
  const batch = status.batch;
  const active = Boolean(status.active);
  const cleanableCount = (batch?.topics || [])
    .filter((topic) => CLEANABLE_STATUSES.includes(topic.status)).length;
  runButton.disabled = active;
  stopButton.disabled = !active;
  cleanButton.disabled = active || cleanableCount === 0;
  processState.textContent = active ? `Running PID ${status.pid}` : "Idle";
  runMeta.textContent = batch
    ? `${batch.topic_count || 0} topic(s) - ${batch.current_step || batch.status || "pending"}`
    : `${topicLines().length} topic(s) ready`;

  renderTotals(batch);
  renderTopics(batch);
  currentStep.textContent = batch?.current_step || "No run";

  const topic = batch?.topics?.find((item) => item.topic_index === batch.current_topic_index);
  currentTopic.textContent = topic?.topic_preview || "-";

  logOutput.textContent = [status.stdout, status.stderr].filter(Boolean).join("\n\n");
  if (logOutput.textContent.trim()) {
    logOutput.scrollTop = logOutput.scrollHeight;
  }
}

async function loadConfig() {
  const config = await requestJson("/api/config");
  topicsInput.value = config.topics || "";
  setSegment("resolution", config.resolution || "720p");
  setSegment("duration", config.duration || "10s");
  setSegment("clipMode", config.clipMode || "short");
  runMeta.textContent = `${topicLines().length} topic(s) ready`;
}

async function refreshStatus() {
  try {
    renderStatus(await requestJson("/api/status"));
    setMessage("");
  } catch (error) {
    setMessage(error.message);
  }
}

async function startRun() {
  setMessage("");
  try {
    await requestJson("/api/run", {
      method: "POST",
      body: JSON.stringify({
        topics: topicsInput.value,
        resolution: state.resolution,
        duration: state.duration,
        clipMode: state.clipMode
      })
    });
    await refreshStatus();
  } catch (error) {
    setMessage(error.message);
  }
}

async function stopRun() {
  setMessage("");
  try {
    await requestJson("/api/stop", {
      method: "POST",
      body: "{}"
    });
    await refreshStatus();
  } catch (error) {
    setMessage(error.message);
  }
}

async function cleanCompleted() {
  setMessage("");
  const confirmed = window.confirm("Xoa output va go cac topic da hoan tat khoi danh sach?");
  if (!confirmed) {
    return;
  }

  try {
    const result = await requestJson("/api/clean-completed", {
      method: "POST",
      body: "{}"
    });
    if (typeof result.topics === "string") {
      topicsInput.value = result.topics;
    }
    await refreshStatus();
    setMessage(`Cleaned ${result.cleaned_count} completed topic(s).`, "success");
  } catch (error) {
    setMessage(error.message);
  }
}

initSegments();
runButton.addEventListener("click", startRun);
stopButton.addEventListener("click", stopRun);
refreshButton.addEventListener("click", refreshStatus);
cleanButton.addEventListener("click", cleanCompleted);
topicsInput.addEventListener("input", () => {
  runMeta.textContent = `${topicLines().length} topic(s) ready`;
});

await loadConfig();
await refreshStatus();
setInterval(refreshStatus, 2500);
