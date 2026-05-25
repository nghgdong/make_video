import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT_DIR, "web");
const CONFIG_PATH = path.join(ROOT_DIR, "config.local.json");
const UI_INPUT_PATH = path.join(ROOT_DIR, "input", "ui-topics.txt");
const OUTPUT_DIR = path.join(ROOT_DIR, "output");
const WEB_CONFIG_PATH = path.join(OUTPUT_DIR, "web-config.json");
const STDOUT_PATH = path.join(OUTPUT_DIR, "web-run.stdout.log");
const STDERR_PATH = path.join(OUTPUT_DIR, "web-run.stderr.log");
const PORT = Number(process.env.PORT || 4321);
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p"]);
const ALLOWED_DURATIONS = new Set(["6s", "10s"]);
const ALLOWED_CLIP_MODES = new Set(["short", "long"]);
const LONG_CLIP_SCENE_COUNT = 6;
const CLEANABLE_STATUSES = new Set(["completed", "merged", "skipped", "cleaned"]);

let activeRun = null;

function jsonResponse(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function textResponse(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "content-type": contentType,
    "cache-control": "no-store"
  });
  res.end(body);
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

async function readOptionalText(filePath, fallback = "") {
  return fs.readFile(filePath, "utf8").catch(() => fallback);
}

async function readRequestJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 200000) {
      throw new Error("Request body is too large.");
    }
  }

  return JSON.parse(body || "{}");
}

function topicCount(rawTopics) {
  return rawTopics
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean).length;
}

function durationSeconds(duration) {
  const match = String(duration).match(/^(\d+)s$/i);
  return match ? Number(match[1]) : 10;
}

function sceneCountForMode(clipMode) {
  return clipMode === "long" ? LONG_CLIP_SCENE_COUNT : 1;
}

function clipModeFromConfig(config) {
  const sceneCount = Number(config.video?.sceneCount || 1);
  return sceneCount > 1 || config.merge?.enabled === true ? "long" : "short";
}

function splitTopics(rawTopics, separator) {
  if (separator === "line") {
    return rawTopics
      .split(/\r?\n/)
      .map((topic) => topic.trim())
      .filter(Boolean);
  }

  return rawTopics
    .split(/\r?\n[ \t]*\r?\n/)
    .map((topic) => topic.trim())
    .filter(Boolean);
}

function topicPreview(topic) {
  return topic.split(/\r?\n/)[0]?.slice(0, 160) || "";
}

function removeTopicsFromText(rawTopics, topicsToRemove, separator) {
  const removeCounts = new Map();
  for (const topic of topicsToRemove) {
    const preview = topic.topic_preview || "";
    if (!preview) {
      continue;
    }
    removeCounts.set(preview, (removeCounts.get(preview) || 0) + 1);
  }

  const keptTopics = [];
  let removedCount = 0;
  for (const topic of splitTopics(rawTopics, separator)) {
    const preview = topicPreview(topic);
    const remaining = removeCounts.get(preview) || 0;
    if (remaining > 0) {
      removeCounts.set(preview, remaining - 1);
      removedCount += 1;
      continue;
    }
    keptTopics.push(topic);
  }

  const joiner = separator === "line" ? "\n" : "\n\n";
  return {
    text: keptTopics.length > 0 ? `${keptTopics.join(joiner)}\n` : "",
    removedCount
  };
}

function ensureSafeRelativePath(filePath) {
  const resolved = path.resolve(ROOT_DIR, filePath);
  const root = path.resolve(ROOT_DIR);
  const normalized = resolved.toLowerCase();
  const normalizedRoot = root.toLowerCase();
  if (normalized !== normalizedRoot && !normalized.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error(`Path escapes project root: ${filePath}`);
  }
  return resolved;
}

function ensureSafeOutputChild(filePath) {
  const resolved = path.resolve(ROOT_DIR, filePath);
  const outputRoot = path.resolve(OUTPUT_DIR);
  const normalized = resolved.toLowerCase();
  const normalizedRoot = outputRoot.toLowerCase();
  if (normalized === normalizedRoot || !normalized.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error(`Refusing to clean path outside output topic folders: ${filePath}`);
  }
  return resolved;
}

function tailText(text, maxLines = 180) {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
}

function recomputeBatchTotals(batch) {
  const totals = {
    pending: 0,
    running: 0,
    completed: 0,
    skipped: 0,
    failed: 0
  };

  for (const topic of batch.topics || []) {
    if (topic.status === "failed") {
      totals.failed += 1;
    } else if (topic.status === "skipped") {
      totals.skipped += 1;
    } else if (topic.status === "merged" || topic.status === "completed") {
      totals.completed += 1;
    } else if (topic.status === "pending") {
      totals.pending += 1;
    } else {
      totals.running += 1;
    }
  }

  batch.totals = totals;
  if (totals.failed > 0 && totals.pending === 0 && totals.running === 0) {
    batch.status = "completed_with_errors";
  } else if (totals.pending === 0 && totals.running === 0) {
    batch.status = "completed";
  } else if (totals.running > 0) {
    batch.status = "running";
  } else {
    batch.status = "pending";
  }
  batch.updated_at = new Date().toISOString();
}

async function getStatus() {
  const batch = await readJson(path.join(OUTPUT_DIR, "batch.json")).catch(() => null);
  const stdout = tailText(await readOptionalText(STDOUT_PATH));
  const stderr = tailText(await readOptionalText(STDERR_PATH));
  const active = Boolean(activeRun && !activeRun.exit);

  return {
    active,
    pid: activeRun?.process?.pid || null,
    started_at: activeRun?.startedAt || null,
    exit: activeRun?.exit || null,
    batch,
    stdout,
    stderr
  };
}

async function getInitialConfig() {
  const config = await readJson(CONFIG_PATH);
  const inputFile = ensureSafeRelativePath(config.inputFile || "input/topic.txt");
  const topics = await readOptionalText(inputFile);
  return {
    topics,
    resolution: config.video?.resolution || "720p",
    duration: config.video?.duration || "10s",
    clipMode: clipModeFromConfig(config),
    outputDir: config.outputDir || "output"
  };
}

function assertRunInput(data) {
  const topics = String(data.topics || "").trim();
  const resolution = String(data.resolution || "");
  const duration = String(data.duration || "");
  const clipMode = String(data.clipMode || "short");

  if (!topics) {
    throw new Error("Topic is required.");
  }
  if (topicCount(topics) === 0) {
    throw new Error("Topic list does not contain any non-empty lines.");
  }
  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    throw new Error("Resolution must be 480p or 720p.");
  }
  if (!ALLOWED_DURATIONS.has(duration)) {
    throw new Error("Duration must be 6s or 10s.");
  }
  if (!ALLOWED_CLIP_MODES.has(clipMode)) {
    throw new Error("Clip mode must be short or long.");
  }

  return { topics, resolution, duration, clipMode };
}

async function startRun(data) {
  if (activeRun && !activeRun.exit) {
    throw new Error("A run is already active.");
  }

  const input = assertRunInput(data);
  await fs.mkdir(path.dirname(UI_INPUT_PATH), { recursive: true });
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  await fs.writeFile(UI_INPUT_PATH, `${input.topics}\n`, "utf8");

  const config = await readJson(CONFIG_PATH);
  config.inputFile = path.relative(ROOT_DIR, UI_INPUT_PATH).replace(/\\/g, "/");
  config.outputDir = config.outputDir || "output";
  config.topics = {
    ...(config.topics || {}),
    separator: "line"
  };
  config.video = {
    ...(config.video || {}),
    resolution: input.resolution,
    duration: input.duration,
    sceneCount: sceneCountForMode(input.clipMode)
  };
  config.merge = {
    ...(config.merge || {}),
    enabled: input.clipMode === "long",
    outputFile: `clip_${sceneCountForMode(input.clipMode) * durationSeconds(input.duration)}s.mp4`,
    targetDurationSeconds: sceneCountForMode(input.clipMode) * durationSeconds(input.duration)
  };
  config.batch = {
    ...(config.batch || {}),
    resume: false,
    skipCompleted: false
  };
  await fs.writeFile(WEB_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await fs.writeFile(STDOUT_PATH, "", "utf8");
  await fs.writeFile(STDERR_PATH, "", "utf8");

  const stdout = fsSync.openSync(STDOUT_PATH, "a");
  const stderr = fsSync.openSync(STDERR_PATH, "a");
  const child = spawn(process.execPath, ["src/index.js", "--config", path.relative(ROOT_DIR, WEB_CONFIG_PATH)], {
    cwd: ROOT_DIR,
    stdio: ["ignore", stdout, stderr],
    windowsHide: true
  });

  activeRun = {
    process: child,
    startedAt: new Date().toISOString(),
    exit: null
  };

  child.on("exit", (code, signal) => {
    activeRun.exit = {
      code,
      signal,
      finished_at: new Date().toISOString()
    };
    fsSync.closeSync(stdout);
    fsSync.closeSync(stderr);
  });

  return {
    pid: child.pid,
    topic_count: topicCount(input.topics),
    resolution: input.resolution,
    duration: input.duration,
    clipMode: input.clipMode,
    sceneCount: sceneCountForMode(input.clipMode)
  };
}

async function stopRun() {
  if (!activeRun || activeRun.exit) {
    return { stopped: false };
  }

  activeRun.process.kill();
  return { stopped: true, pid: activeRun.process.pid };
}

async function getInputPathsToClean(batch) {
  const inputPaths = new Set();
  const addInputPath = (filePath) => {
    if (!filePath) {
      return;
    }
    inputPaths.add(ensureSafeRelativePath(filePath));
  };

  addInputPath(batch.source_topic_file);
  addInputPath(UI_INPUT_PATH);

  const config = await readJson(CONFIG_PATH).catch(() => null);
  addInputPath(config?.inputFile || "input/topic.txt");

  return Array.from(inputPaths);
}

async function removeCleanedTopicsFromInputFiles(cleanedTopics, batch) {
  if (cleanedTopics.length === 0) {
    return [];
  }

  const updates = [];
  const inputPaths = await getInputPathsToClean(batch);
  for (const inputPath of inputPaths) {
    const rawTopics = await fs.readFile(inputPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });
    if (rawTopics === null) {
      continue;
    }

    const separator = inputPath === UI_INPUT_PATH ? "line" : batch.separator || "blank-line";
    const result = removeTopicsFromText(rawTopics, cleanedTopics, separator);
    if (result.removedCount === 0) {
      continue;
    }

    await fs.writeFile(inputPath, result.text, "utf8");
    updates.push({
      input_file: path.relative(ROOT_DIR, inputPath).replace(/\\/g, "/"),
      removed_count: result.removedCount
    });
  }

  return updates;
}

async function cleanCompletedOutputs() {
  if (activeRun && !activeRun.exit) {
    throw new Error("Stop the active run before cleaning completed outputs.");
  }

  const batchPath = path.join(OUTPUT_DIR, "batch.json");
  const batch = await readJson(batchPath);
  const cleaned = [];
  const remainingTopics = [];

  for (const topic of batch.topics || []) {
    if (!CLEANABLE_STATUSES.has(topic.status)) {
      remainingTopics.push(topic);
      continue;
    }

    const outputDir = ensureSafeOutputChild(topic.output_dir);
    await fs.rm(outputDir, { recursive: true, force: true });
    cleaned.push({
      topic_index: topic.topic_index,
      topic_preview: topic.topic_preview || "",
      output_dir: outputDir
    });
  }

  const inputUpdates = await removeCleanedTopicsFromInputFiles(cleaned, batch);
  batch.topics = remainingTopics;
  batch.topic_count = remainingTopics.length;
  if (!remainingTopics.some((topic) => topic.topic_index === batch.current_topic_index)) {
    batch.current_topic_index = null;
  }
  recomputeBatchTotals(batch);
  batch.current_step = cleaned.length > 0 ? "cleaned_completed_topics" : batch.current_step;
  await fs.writeFile(batchPath, `${JSON.stringify(batch, null, 2)}\n`, "utf8");
  const config = await getInitialConfig().catch(() => null);

  return {
    cleaned_count: cleaned.length,
    cleaned,
    input_updates: inputUpdates,
    topics: config?.topics ?? null
  };
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requestPath = url.pathname === "/" ? "/index.html" : url.pathname;
  const targetPath = path.resolve(WEB_DIR, `.${requestPath}`);
  if (!targetPath.startsWith(WEB_DIR)) {
    textResponse(res, 403, "Forbidden");
    return;
  }

  const ext = path.extname(targetPath);
  const contentType = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8"
  }[ext] || "application/octet-stream";

  const file = await fs.readFile(targetPath).catch(() => null);
  if (!file) {
    textResponse(res, 404, "Not found");
    return;
  }

  res.writeHead(200, {
    "content-type": contentType,
    "cache-control": "no-store"
  });
  res.end(file);
}

async function route(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/config") {
      jsonResponse(res, 200, await getInitialConfig());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      jsonResponse(res, 200, await getStatus());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      jsonResponse(res, 200, await startRun(await readRequestJson(req)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      jsonResponse(res, 200, await stopRun());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/clean-completed") {
      jsonResponse(res, 200, await cleanCompletedOutputs());
      return;
    }

    await serveStatic(req, res);
  } catch (error) {
    jsonResponse(res, 400, {
      error: error.message
    });
  }
}

http.createServer(route).listen(PORT, "127.0.0.1", () => {
  console.log(`Grok Web Video UI: http://127.0.0.1:${PORT}`);
});
