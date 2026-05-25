import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const DEFAULT_CONFIG_PATH = "config.local.json";
const DEFAULT_SCENE_COUNT = 1;
const DEFAULT_CLIP_DURATION = "10s";
const DEFAULT_VIDEO_RESOLUTION = "720p";

function nowIso() {
  return new Date().toISOString();
}

function parseArgs(argv) {
  const args = {
    configPath: DEFAULT_CONFIG_PATH,
    mergeOnly: false
  };

  for (let i = 2; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--config" && argv[i + 1]) {
      args.configPath = argv[i + 1];
      i += 1;
    } else if (value.startsWith("--config=")) {
      args.configPath = value.slice("--config=".length);
    } else if (value === "--merge-only") {
      args.mergeOnly = true;
    } else if (value === "--help" || value === "-h") {
      args.help = true;
    }
  }

  return args;
}

function printHelp() {
  console.log("Usage: npm start -- --config config.local.json");
  console.log("       npm run merge -- --config config.local.json");
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

function createLogger(outputDir) {
  const logPath = path.join(outputDir, "run.log");

  function write(level, message, meta) {
    const line = `[${nowIso()}] [${level}] ${message}`;
    console.log(line);
    fsSync.appendFileSync(logPath, `${line}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`, "utf8");
  }

  return {
    info: (message, meta) => write("INFO", message, meta),
    warn: (message, meta) => write("WARN", message, meta),
    error: (message, meta) => write("ERROR", message, meta),
    path: logPath
  };
}

function resolveFromCwd(value) {
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

function splitTopics(rawText, config) {
  const separator = config.topics?.separator || "blank-line";
  if (separator === "line") {
    return rawText
      .split(/\r?\n/)
      .map((topic) => topic.trim())
      .filter(Boolean);
  }

  if (separator === "blank-line") {
    return rawText
      .split(/\r?\n[ \t]*\r?\n/)
      .map((topic) => topic.trim())
      .filter(Boolean);
  }

  throw new Error(`Unsupported topics.separator value: ${separator}. Use "blank-line" or "line".`);
}

function getClipDuration(config) {
  return config.video?.duration || DEFAULT_CLIP_DURATION;
}

function getClipDurationSeconds(config) {
  const match = String(getClipDuration(config)).match(/^(\d+)s$/i);
  return match ? Number(match[1]) : 10;
}

function getSceneCount(config) {
  const parsed = Number(config.video?.sceneCount ?? DEFAULT_SCENE_COUNT);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
    throw new Error("video.sceneCount must be an integer from 1 to 20.");
  }
  return parsed;
}

function getTargetDurationSeconds(config) {
  return getSceneCount(config) * getClipDurationSeconds(config);
}

function getVideoResolution(config) {
  return config.video?.resolution || DEFAULT_VIDEO_RESOLUTION;
}

function optionSelectorSpecs(value) {
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactPattern = `/^${escaped}$/i`;
  return [
    {
      kind: "role",
      role: "radio",
      name: exactPattern
    },
    {
      kind: "role",
      role: "button",
      name: exactPattern
    },
    {
      kind: "text",
      value: exactPattern
    }
  ];
}

function slugifyTopic(topic) {
  const firstLine = topic.split(/\r?\n/)[0] || "topic";
  const withoutMarks = firstLine.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const slug = withoutMarks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");

  return slug || "topic";
}

function buildTopicOutputDir(rootOutputDir, topic, index, usedNames) {
  const prefix = String(index + 1).padStart(2, "0");
  const baseName = `${prefix}_${slugifyTopic(topic)}`;
  let folderName = baseName;
  let suffix = 2;

  while (usedNames.has(folderName)) {
    folderName = `${baseName}-${suffix}`;
    suffix += 1;
  }

  usedNames.add(folderName);
  return path.join(rootOutputDir, folderName);
}

function compilePattern(value) {
  if (value instanceof RegExp) {
    return value;
  }

  if (typeof value !== "string") {
    return new RegExp(String(value), "i");
  }

  const match = value.match(/^\/(.+)\/([dgimsuvy]*)$/);
  if (match) {
    return new RegExp(match[1], match[2]);
  }

  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

function locatorFromSpec(page, spec) {
  if (typeof spec === "string") {
    return page.locator(spec);
  }

  if (!spec || typeof spec !== "object") {
    throw new Error(`Invalid selector spec: ${JSON.stringify(spec)}`);
  }

  if (spec.kind === "css") {
    return page.locator(spec.value);
  }

  if (spec.kind === "role") {
    const options = {};
    if (spec.name) {
      options.name = compilePattern(spec.name);
    }
    return page.getByRole(spec.role, options);
  }

  if (spec.kind === "text") {
    return page.getByText(compilePattern(spec.value));
  }

  if (spec.kind === "testId") {
    return page.getByTestId(spec.value);
  }

  throw new Error(`Unsupported selector kind: ${spec.kind}`);
}

async function findFirstVisible(page, specs, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  const errors = [];

  while (Date.now() < deadline) {
    for (const spec of specs) {
      const locator = locatorFromSpec(page, spec);
      const count = await locator.count().catch((error) => {
        errors.push(error.message);
        return 0;
      });

      for (let i = count - 1; i >= 0; i -= 1) {
        const item = locator.nth(i);
        if (await item.isVisible().catch(() => false)) {
          return item;
        }
      }
    }

    await page.waitForTimeout(500);
  }

  throw new Error(
    `Could not find ${description} within ${timeoutMs}ms. Update the matching selector in config.local.json. Last selector errors: ${errors.slice(-3).join(" | ")}`
  );
}

async function visibleCountForSpec(page, spec) {
  const locator = locatorFromSpec(page, spec);
  const count = await locator.count().catch(() => 0);
  let visibleCount = 0;

  for (let i = 0; i < count; i += 1) {
    if (await locator.nth(i).isVisible().catch(() => false)) {
      visibleCount += 1;
    }
  }

  return visibleCount;
}

async function captureVisibleCounts(page, specs) {
  const counts = [];
  for (const spec of specs) {
    counts.push(await visibleCountForSpec(page, spec));
  }
  return counts;
}

async function findVisibleAfterBaseline(page, specs, baselineCounts, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    for (let specIndex = 0; specIndex < specs.length; specIndex += 1) {
      const baseline = baselineCounts[specIndex] || 0;
      const locator = locatorFromSpec(page, specs[specIndex]);
      const count = await locator.count().catch(() => 0);
      let visibleCount = 0;
      let latestNewVisible = null;

      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (await item.isVisible().catch(() => false)) {
          visibleCount += 1;
          if (visibleCount > baseline) {
            latestNewVisible = item;
          }
        }
      }

      if (latestNewVisible) {
        return latestNewVisible;
      }
    }

    await page.waitForTimeout(500);
  }

  throw new Error(`Could not find newly generated ${description} within ${timeoutMs}ms.`);
}

async function captureVisibleVideoSources(page, specs) {
  const sources = [];

  for (const spec of specs) {
    const locator = locatorFromSpec(page, spec);
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!await item.isVisible().catch(() => false)) {
        continue;
      }

      const src = await item.evaluate((video) => video.currentSrc || video.src || "").catch(() => "");
      if (src) {
        sources.push(src);
      }
    }
  }

  return sources;
}

async function findNewVisibleVideo(page, specs, baselineSources, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const baseline = new Set(baselineSources);

  while (Date.now() < deadline) {
    for (const spec of specs) {
      const locator = locatorFromSpec(page, spec);
      const count = await locator.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i -= 1) {
        const item = locator.nth(i);
        if (!await item.isVisible().catch(() => false)) {
          continue;
        }

        const src = await item.evaluate((video) => video.currentSrc || video.src || "").catch(() => "");
        if (src && !baseline.has(src)) {
          return item;
        }
      }
    }

    await page.waitForTimeout(1000);
  }

  throw new Error(`Could not find a newly generated video with a new source within ${timeoutMs}ms.`);
}

async function fillLocator(page, locator, text) {
  await locator.click();
  try {
    await locator.fill("", { timeout: 5000 });
    await locator.fill(text, { timeout: 5000 });
  } catch {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(text);
  }
}

async function clickOptionalVisible(page, specs, timeoutMs, description, logger) {
  if (!specs || specs.length === 0) {
    return false;
  }

  const locator = await findFirstVisible(page, specs, timeoutMs, description).catch(() => null);
  if (!locator) {
    return false;
  }

  await locator.click();
  logger.info(`Clicked optional ${description}.`);
  return true;
}

async function clickRequiredVisible(page, specs, timeoutMs, description, logger) {
  if (!specs || specs.length === 0) {
    throw new Error(`Missing selector config for ${description}. Update config.local.json.`);
  }

  const locator = await findFirstVisible(page, specs, timeoutMs, description);
  await locator.click({ timeout: timeoutMs });
  logger.info(`Selected ${description}.`);
  return true;
}

async function promptEnter(message) {
  if (!input.isTTY || !output.isTTY) {
    return false;
  }

  const rl = readline.createInterface({ input, output });
  try {
    await rl.question(`${message}\nPress Enter to continue...`);
    return true;
  } finally {
    rl.close();
  }
}

async function pageText(page) {
  return page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
}

async function needsHumanIntervention(page, config) {
  const currentUrl = page.url().toLowerCase();
  const urlPatterns = config.grok.humanIntervention?.urlPatterns || [];
  for (const pattern of urlPatterns) {
    if (currentUrl.includes(pattern.toLowerCase())) {
      return { reason: `URL matches ${pattern}` };
    }
  }

  const text = await pageText(page);
  const textPatterns = config.grok.humanIntervention?.textPatterns || [];
  for (const pattern of textPatterns) {
    if (compilePattern(pattern).test(text)) {
      return { reason: `Page text matches ${pattern}` };
    }
  }

  return null;
}

async function requireHumanIfNeeded(page, config, logger, phase) {
  for (;;) {
    const gate = await needsHumanIntervention(page, config);
    if (!gate) {
      return;
    }

    logger.warn(`Manual intervention required during ${phase}: ${gate.reason}`);
    const waitedForEnter = await promptEnter("Finish Cloudflare verification or login manually in the opened Chrome window.");
    if (!waitedForEnter) {
      logger.warn("Non-interactive terminal detected; waiting for the page to clear manual verification/login.");
      await page.waitForTimeout(5000);
    }
    await page.waitForLoadState("domcontentloaded", { timeout: config.timeouts.pageLoadMs }).catch(() => {});
    await page.waitForTimeout(1500);
  }
}

function buildScriptPrompt(topic, config) {
  const duration = getClipDuration(config);
  const sceneCount = getSceneCount(config);
  const totalDurationSeconds = getTargetDurationSeconds(config);
  const sceneBlocks = Array.from({ length: sceneCount }, (_, index) => [
    "    {",
    `      "scene_number": ${index + 1},`,
    `      "duration": "${duration}",`,
    "      \"story_action\": \"string\",",
    "      \"video_prompt\": \"string\",",
    "      \"camera_direction\": \"string\",",
    "      \"continuity_note\": \"string\"",
    `    }${index < sceneCount - 1 ? "," : ""}`
  ].join("\n"));
  return [
    "Bạn là đạo diễn video AI và prompt engineer cho Grok video generation.",
    `Write a ${totalDurationSeconds}-second video script from the topic below.`,
    "",
    "Yêu cầu bắt buộc:",
    "- Chỉ trả về một JSON object hợp lệ. Không markdown, không giải thích ngoài JSON.",
    `- Video final length is ${totalDurationSeconds} seconds, split into exactly ${sceneCount} scene(s). Every scene duration must be "${duration}".`,
    "- Nhân vật chính, trang phục, bối cảnh, phong cách hình ảnh, bảng màu và ánh sáng phải được mô tả rõ trong video_prompt.",
    "- Video_prompt phải lặp lại mô tả nhân vật chính, trang phục, bối cảnh/thế giới, phong cách hình ảnh, màu sắc và ánh sáng.",
    `- Cảnh phải có một hành động rõ ràng, phù hợp video ${duration}.`,
    "- Viết prompt video bằng tiếng Anh để tăng khả năng tạo video ổn định.",
    "- Nếu có nhiều cảnh, mỗi cảnh phải tiếp nối tự nhiên từ cảnh trước đó.",
    "",
    "Schema JSON bắt buộc:",
    "{",
    "  \"title\": \"string\",",
    "  \"core_story\": \"string\",",
    "  \"character_consistency\": \"string\",",
    "  \"environment_consistency\": \"string\",",
    "  \"visual_style\": \"string\",",
    "  \"negative_prompt\": \"string\",",
    "  \"scenes\": [",
    sceneBlocks.join("\n"),
    "  ]",
    "}",
    "",
    "Chủ đề:",
    topic.trim()
  ].join("\n");
}

function buildScenePrompt(script, scene) {
  const duration = scene.duration || DEFAULT_CLIP_DURATION;
  return [
    scene.video_prompt,
    "",
    `Camera direction: ${scene.camera_direction}`,
    `Continuity note: ${scene.continuity_note}`,
    `Negative prompt: ${script.negative_prompt}`,
    "",
    `Generate exactly one ${duration} video. Keep the same main character, outfit, environment design, visual style, color palette, and lighting described above.`
  ].join("\n");
}

function findBalancedJson(text, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < text.length; i += 1) {
    const char = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }

  return null;
}

function extractScriptObject(text, config) {
  const errors = [];
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];

  for (const match of fenced) {
    try {
      const candidate = JSON.parse(match[1]);
      validateScript(candidate, config);
      return candidate;
    } catch (error) {
      errors.push(error.message);
    }
  }

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "{") {
      continue;
    }

    const candidateText = findBalancedJson(text, i);
    if (!candidateText) {
      continue;
    }

    try {
      const candidate = JSON.parse(candidateText);
      validateScript(candidate, config);
      return candidate;
    } catch (error) {
      errors.push(error.message);
    }
  }

  const detail = errors.length > 0 ? ` Last validation error: ${errors[errors.length - 1]}` : "";
  throw new Error(`Grok response did not contain a valid script JSON object.${detail}`);
}

function validateScript(script, config = {}) {
  const duration = getClipDuration(config);
  const sceneCount = getSceneCount(config);
  const requiredRoot = [
    "title",
    "core_story",
    "character_consistency",
    "environment_consistency",
    "visual_style",
    "negative_prompt",
    "scenes"
  ];

  for (const key of requiredRoot) {
    if (!(key in script)) {
      throw new Error(`script.json is missing root field: ${key}`);
    }
  }

  if (!Array.isArray(script.scenes) || script.scenes.length !== sceneCount) {
    throw new Error(`script.json must contain exactly ${sceneCount} scene(s).`);
  }

  const requiredScene = [
    "scene_number",
    "duration",
    "story_action",
    "video_prompt",
    "camera_direction",
    "continuity_note"
  ];

  script.scenes.forEach((scene, index) => {
    for (const key of requiredScene) {
      if (!(key in scene)) {
        throw new Error(`Scene ${index + 1} is missing field: ${key}`);
      }
    }

    if (Number(scene.scene_number) !== index + 1) {
      throw new Error(`Scene ${index + 1} has invalid scene_number: ${scene.scene_number}`);
    }

    if (scene.duration !== duration) {
      throw new Error(`Scene ${index + 1} duration must be "${duration}".`);
    }
  });
}

async function getLatestResponseText(page, config) {
  const specs = config.grok.selectors.assistantMessages;
  const locator = await findFirstVisible(page, specs, config.timeouts.selectorMs, "assistant response container");
  return locator.innerText({ timeout: config.timeouts.selectorMs });
}

async function waitForValidatedScriptResponse(page, config, logger) {
  const deadline = Date.now() + config.timeouts.scriptResponseMs;
  let lastText = "";
  let lastChange = Date.now();
  let lastValidScript = null;
  let lastValidationError = null;

  while (Date.now() < deadline) {
    const text = await getLatestResponseText(page, config).catch(() => "");
    if (text && text !== lastText) {
      lastText = text;
      lastChange = Date.now();

      try {
        const script = extractScriptObject(text, config);
        lastValidScript = script;
        lastValidationError = null;
      } catch (error) {
        lastValidationError = error;
      }
    }

    if (lastValidScript && Date.now() - lastChange >= config.timeouts.responseStableMs) {
      return lastValidScript;
    }

    await page.waitForTimeout(1000);
  }

  if (lastValidScript) {
    logger.warn("Script response became valid but did not stabilize before timeout; using latest valid JSON.");
    return lastValidScript;
  }

  throw lastValidationError || new Error("Timed out waiting for a valid Grok script JSON response.");
}

async function sendPrompt(page, prompt, selectors, config, logger, phase) {
  await requireHumanIfNeeded(page, config, logger, phase);
  const inputBox = await findFirstVisible(page, selectors.input, config.timeouts.selectorMs, `${phase} prompt input`);
  await fillLocator(page, inputBox, prompt);

  const sendSpecs = selectors.send;
  const sendButton = await findFirstVisible(page, sendSpecs, 3000, `${phase} send/generate button`).catch(() => null);
  if (sendButton) {
    await sendButton.click();
  } else {
    await inputBox.press("Enter");
  }
}

async function createScript(page, topic, config, logger) {
  await page.goto(config.grok.chatUrl, {
    waitUntil: "domcontentloaded",
    timeout: config.timeouts.pageLoadMs
  });
  await requireHumanIfNeeded(page, config, logger, "chat startup");

  let lastError = null;
  const attempts = config.retry.scriptAttempts || 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    logger.info(`Requesting ${getSceneCount(config)} scene(s) x ${getClipDuration(config)} script from Grok, attempt ${attempt}/${attempts}`);
    const prompt = attempt === 1
      ? buildScriptPrompt(topic, config)
      : [
        "Output trước đó không parse được hoặc thiếu field bắt buộc.",
        "Hãy trả về lại đúng một JSON object hợp lệ theo schema đã yêu cầu, không markdown và không giải thích."
      ].join("\n");

    await sendPrompt(
      page,
      prompt,
      {
        input: config.grok.selectors.chatInput,
        send: config.grok.selectors.sendButton
      },
      config,
      logger,
      "script generation"
    );

    try {
      const script = await waitForValidatedScriptResponse(page, config, logger);
      logger.info("Script JSON parsed and validated.");
      return script;
    } catch (error) {
      lastError = error;
      logger.warn(`Script response validation failed: ${error.message}`);
    }
  }

  throw lastError || new Error("Could not create a valid script.");
}

async function waitForVideoReady(page, config, logger, baseline) {
  const deadline = Date.now() + config.timeouts.videoGenerationMs;
  const videoSpecs = config.grok.videoSelectors.videoElement || [{ kind: "css", value: "video" }];
  const downloadSpecs = config.grok.videoSelectors.downloadButton || [];

  while (Date.now() < deadline) {
    await requireHumanIfNeeded(page, config, logger, "video generation");

    const video = await findNewVisibleVideo(page, videoSpecs, baseline.videoSources, 1000).catch(() => null);
    if (video) {
      return { video };
    }

    if (downloadSpecs.length > 0) {
      const downloadButton = await findVisibleAfterBaseline(
        page,
        downloadSpecs,
        baseline.downloadCounts,
        1000,
        "download button"
      ).catch(() => null);
      if (downloadButton) {
        return { downloadButton };
      }
    }

    await page.waitForTimeout(3000);
  }

  throw new Error(`Video did not become ready within ${config.timeouts.videoGenerationMs}ms.`);
}

async function saveVideoFromElement(page, videoLocator, targetPath) {
  const src = await videoLocator.evaluate((video) => video.currentSrc || video.src || "");
  if (!src || src.startsWith("blob:")) {
    throw new Error("Video element exists but does not expose a downloadable http(s) src.");
  }

  const response = await page.request.get(src);
  if (!response.ok()) {
    throw new Error(`Failed to fetch video src ${src}: HTTP ${response.status()}`);
  }

  const body = await response.body();
  assertVideoBuffer(body, src);
  await fs.writeFile(targetPath, body);
}

function assertVideoBuffer(buffer, source) {
  const isMp4 = buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
  const isWebm = buffer.length >= 4
    && buffer[0] === 0x1A
    && buffer[1] === 0x45
    && buffer[2] === 0xDF
    && buffer[3] === 0xA3;

  if (!isMp4 && !isWebm) {
    const signature = buffer.subarray(0, 8).toString("hex");
    throw new Error(`Downloaded file is not a recognized video container. Source: ${source}. Signature: ${signature}`);
  }
}

async function assertVideoFile(filePath, source) {
  const buffer = await fs.readFile(filePath);
  assertVideoBuffer(buffer, source);
}

async function isValidVideoFile(filePath) {
  try {
    await assertVideoFile(filePath, filePath);
    return true;
  } catch {
    return false;
  }
}

async function downloadSceneVideo(page, targetPath, config, logger, baseline) {
  const downloadSpecs = config.grok.videoSelectors.downloadButton || [];
  const videoSpecs = config.grok.videoSelectors.videoElement || [{ kind: "css", value: "video" }];
  const attempts = config.retry.downloadAttempts || 1;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    logger.info(`Downloading video, attempt ${attempt}/${attempts}`);

    if (downloadSpecs.length > 0) {
      const downloadButton = await findVisibleAfterBaseline(
        page,
        downloadSpecs,
        baseline.downloadCounts,
        3000,
        "download button"
      ).catch(() => null);
      if (downloadButton) {
        let downloadPromise = null;
        try {
          downloadPromise = page.waitForEvent("download", { timeout: config.timeouts.downloadMs });
          downloadPromise.catch(() => {});
          await downloadButton.click();
          const download = await downloadPromise;
          await download.saveAs(targetPath);
          await assertVideoFile(targetPath, download.suggestedFilename());
          return;
        } catch (error) {
          if (downloadPromise) {
            downloadPromise.catch(() => {});
          }
          await fs.unlink(targetPath).catch(() => {});
          lastError = error;
          logger.warn(`Download button failed: ${error.message}`);
        }
      }
    }

    try {
      const video = await findNewVisibleVideo(
        page,
        videoSpecs,
        baseline.videoSources,
        config.timeouts.selectorMs,
      );
      await saveVideoFromElement(page, video, targetPath);
      return;
    } catch (error) {
      lastError = error;
      logger.warn(`Video src download failed: ${error.message}`);
    }
  }

  throw lastError || new Error("Could not download generated video.");
}

async function generateSceneVideo(context, script, scene, config, logger, outputDir) {
  const sceneNumber = String(scene.scene_number).padStart(2, "0");
  const targetPath = path.join(outputDir, `scene_${sceneNumber}.mp4`);
  const prompt = buildScenePrompt(script, scene);
  const attempts = config.retry.videoAttempts || 1;
  const retryDelayMs = toNonNegativeMs(config.retry.videoRetryDelayMs, 0);
  let lastError = null;
  const debugArtifacts = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let page = null;
    logger.info(`Generating scene ${sceneNumber}, attempt ${attempt}/${attempts}`);

    try {
      page = await context.newPage();
      await page.goto(config.grok.videoUrl, {
        waitUntil: "domcontentloaded",
        timeout: config.timeouts.pageLoadMs
      });
      await requireHumanIfNeeded(page, config, logger, `scene ${sceneNumber} startup`);
      await clickOptionalVisible(
        page,
        config.grok.videoSelectors.videoModeButton,
        5000,
        "video mode button",
        logger
      );
      const resolution = getVideoResolution(config);
      const duration = getClipDuration(config);
      await clickRequiredVisible(
        page,
        optionSelectorSpecs(resolution),
        config.timeouts.selectorMs,
        `${resolution} video resolution`,
        logger
      );
      await clickRequiredVisible(
        page,
        optionSelectorSpecs(duration),
        config.timeouts.selectorMs,
        `${duration} video duration`,
        logger
      );
      await page.waitForTimeout(1000);
      const baseline = {
        videoCounts: await captureVisibleCounts(page, config.grok.videoSelectors.videoElement || [{ kind: "css", value: "video" }]),
        videoSources: await captureVisibleVideoSources(page, config.grok.videoSelectors.videoElement || [{ kind: "css", value: "video" }]),
        downloadCounts: await captureVisibleCounts(page, config.grok.videoSelectors.downloadButton || [])
      };

      await sendPrompt(
        page,
        prompt,
        {
          input: config.grok.videoSelectors.promptInput,
          send: config.grok.videoSelectors.generateButton
        },
        config,
        logger,
        `scene ${sceneNumber} video prompt`
      );

      await waitForVideoReady(page, config, logger, baseline);
      await downloadSceneVideo(page, targetPath, config, logger, baseline);
      logger.info(`Scene ${sceneNumber} saved: ${targetPath}`);
      return {
        status: "downloaded",
        file: targetPath,
        prompt
      };
    } catch (error) {
      lastError = error;
      const artifact = await saveDebugArtifacts(
        page,
        outputDir,
        `scene_${sceneNumber}_attempt_${attempt}`,
        error,
        config,
        logger
      ).catch((artifactError) => {
        logger.warn(`Could not save debug artifacts for scene ${sceneNumber}: ${artifactError.message}`);
        return null;
      });
      if (artifact) {
        debugArtifacts.push(artifact);
      }
      logger.warn(`Scene ${sceneNumber} failed: ${error.message}`);
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }

    if (attempt < attempts && retryDelayMs > 0) {
      logger.warn(`Retrying scene ${sceneNumber} after ${(retryDelayMs / 1000).toFixed(1)}s.`);
      await sleepMs(retryDelayMs);
    }
  }

  return {
    status: "failed",
    file: targetPath,
    prompt,
    error: lastError ? lastError.message : "Unknown scene generation error.",
    debug_artifacts: debugArtifacts
  };
}

async function writeScriptJson(outputDir, script) {
  const targetPath = path.join(outputDir, "script.json");
  await fs.writeFile(targetPath, `${JSON.stringify(script, null, 2)}\n`, "utf8");
  return targetPath;
}

async function writeBatchJson(outputDir, batch) {
  const targetPath = path.join(outputDir, "batch.json");
  await fs.writeFile(targetPath, `${JSON.stringify(batch, null, 2)}\n`, "utf8");
  return targetPath;
}

function getMergeConfig(config) {
  const targetDurationSeconds = getTargetDurationSeconds(config);
  return {
    enabled: config.merge?.enabled === true,
    ffmpegPath: config.merge?.ffmpegPath || "ffmpeg",
    ffprobePath: config.merge?.ffprobePath || "ffprobe",
    outputFile: config.merge?.outputFile || `clip_${targetDurationSeconds}s.mp4`,
    targetDurationSeconds: config.merge?.targetDurationSeconds ?? targetDurationSeconds,
    durationToleranceSeconds: config.merge?.durationToleranceSeconds ?? 0.75,
    adjustToTargetDuration: config.merge?.adjustToTargetDuration !== false,
    timeoutMs: config.merge?.timeoutMs || 600000
  };
}

function getBatchConfig(config) {
  return {
    resume: config.batch?.resume !== false,
    skipCompleted: config.batch?.skipCompleted !== false,
    cooldownBetweenScenesMs: toNonNegativeMs(config.batch?.cooldownBetweenScenesMs, 0),
    cooldownBetweenTopicsMs: toNonNegativeMs(config.batch?.cooldownBetweenTopicsMs, 0),
    saveDebugArtifactsOnError: config.batch?.saveDebugArtifactsOnError !== false,
    debugArtifactsDir: config.batch?.debugArtifactsDir || "debug",
    debugArtifactsIncludeHtml: config.batch?.debugArtifactsIncludeHtml !== false,
    debugArtifactsMaxTextChars: toNonNegativeMs(config.batch?.debugArtifactsMaxTextChars, 50000)
  };
}

function toNonNegativeMs(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}

async function sleepMs(ms) {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function applyCooldown(ms, logger, label) {
  if (!ms || ms <= 0) {
    return;
  }

  logger.info(`Cooldown before next ${label}: ${(ms / 1000).toFixed(1)}s.`);
  await sleepMs(ms);
}

function safeArtifactName(value) {
  return String(value || "error")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "error";
}

function artifactTimestamp() {
  return nowIso().replace(/[:.]/g, "-");
}

async function saveDebugArtifacts(page, outputDir, label, error, config, logger) {
  const batchConfig = getBatchConfig(config);
  if (!batchConfig.saveDebugArtifactsOnError) {
    return null;
  }

  const artifactDir = path.join(
    outputDir,
    batchConfig.debugArtifactsDir,
    `${artifactTimestamp()}_${safeArtifactName(label)}`
  );
  await ensureDir(artifactDir);

  const metadata = {
    created_at: nowIso(),
    label,
    error_message: error?.message || String(error || "Unknown error"),
    error_stack: error?.stack || null,
    url: null,
    title: null,
    files: {}
  };

  if (page) {
    metadata.url = page.url();
    metadata.title = await page.title().catch(() => null);

    const screenshotPath = path.join(artifactDir, "screenshot.png");
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true });
      metadata.files.screenshot = screenshotPath;
    } catch (screenshotError) {
      metadata.screenshot_error = screenshotError.message;
    }

    const bodyTextPath = path.join(artifactDir, "body.txt");
    try {
      const text = await pageText(page);
      await fs.writeFile(bodyTextPath, text.slice(0, batchConfig.debugArtifactsMaxTextChars), "utf8");
      metadata.files.body_text = bodyTextPath;
      metadata.body_text_truncated = text.length > batchConfig.debugArtifactsMaxTextChars;
    } catch (bodyError) {
      metadata.body_text_error = bodyError.message;
    }

    if (batchConfig.debugArtifactsIncludeHtml) {
      const htmlPath = path.join(artifactDir, "page.html");
      try {
        await fs.writeFile(htmlPath, await page.content(), "utf8");
        metadata.files.html = htmlPath;
      } catch (htmlError) {
        metadata.html_error = htmlError.message;
      }
    }
  }

  const metadataPath = path.join(artifactDir, "metadata.json");
  metadata.files.metadata = metadataPath;
  await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  logger.warn(`Saved debug artifacts: ${artifactDir}`);

  return artifactDir;
}

function resolveOutputFile(outputDir, outputFile) {
  return path.isAbsolute(outputFile) ? outputFile : path.join(outputDir, outputFile);
}

function getMergedOutputPath(outputDir, config) {
  return resolveOutputFile(outputDir, getMergeConfig(config).outputFile);
}

function getClipOutputPath(outputDir) {
  return path.join(outputDir, "scene_01.mp4");
}

function getCompletedOutputPath(outputDir, config) {
  if (getMergeConfig(config).enabled) {
    return getMergedOutputPath(outputDir, config);
  }

  return getClipOutputPath(outputDir);
}

function quoteConcatPath(filePath) {
  const normalized = path.resolve(filePath).replace(/\\/g, "/").replace(/'/g, "'\\''");
  return `file '${normalized}'`;
}

async function runProcess(command, args, timeoutMs, logger, description) {
  logger.info(`Running ${description}.`);

  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${description} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${description} failed to start: ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);

      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      const tail = stderr.split(/\r?\n/).slice(-12).join("\n");
      reject(new Error(`${description} failed with exit code ${code}.\n${tail}`));
    });
  });
}

async function ffprobeDuration(filePath, mergeConfig) {
  const result = await runProcess(
    mergeConfig.ffprobePath,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=nk=1:nw=1",
      filePath
    ],
    mergeConfig.timeoutMs,
    { info: () => {} },
    `ffprobe duration for ${path.basename(filePath)}`
  );

  const duration = Number.parseFloat(result.stdout.trim());
  if (!Number.isFinite(duration)) {
    throw new Error(`Could not read video duration from ${filePath}.`);
  }

  return duration;
}

async function ffprobeHasAudio(filePath, mergeConfig) {
  const result = await runProcess(
    mergeConfig.ffprobePath,
    [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=index",
      "-of",
      "csv=p=0",
      filePath
    ],
    mergeConfig.timeoutMs,
    { info: () => {} },
    `ffprobe audio streams for ${path.basename(filePath)}`
  );

  return result.stdout.trim().length > 0;
}

async function getSceneVideoPaths(outputDir, config) {
  const files = [];

  for (let i = 1; i <= getSceneCount(config); i += 1) {
    const filePath = path.join(outputDir, `scene_${String(i).padStart(2, "0")}.mp4`);
    await assertVideoFile(filePath, filePath);
    files.push(filePath);
  }

  return files;
}

async function hasCompleteSceneSet(outputDir, config) {
  for (let i = 1; i <= getSceneCount(config); i += 1) {
    const filePath = path.join(outputDir, `scene_${String(i).padStart(2, "0")}.mp4`);
    if (!await isValidVideoFile(filePath)) {
      return false;
    }
  }

  return true;
}

async function discoverMergeOnlyDirs(outputDir, config) {
  const dirs = [];
  if (await hasCompleteSceneSet(outputDir, config)) {
    dirs.push(outputDir);
  }

  const entries = await fs.readdir(outputDir, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const childDir = path.join(outputDir, entry.name);
    if (await hasCompleteSceneSet(childDir, config)) {
      dirs.push(childDir);
    }
  }

  return dirs.sort();
}

async function mergeSceneVideos(outputDir, config, logger) {
  const mergeConfig = getMergeConfig(config);
  if (!mergeConfig.enabled) {
    logger.info("Video merge is disabled in config.");
    return null;
  }

  const sceneFiles = await getSceneVideoPaths(outputDir, config);
  const outputFile = resolveOutputFile(outputDir, mergeConfig.outputFile);
  const concatListPath = path.join(outputDir, ".concat-scenes.txt");
  const rawOutputFile = path.join(outputDir, ".concat-raw.mp4");

  await fs.writeFile(concatListPath, `${sceneFiles.map(quoteConcatPath).join("\n")}\n`, "utf8");
  await fs.rm(rawOutputFile, { force: true }).catch(() => {});
  await fs.rm(outputFile, { force: true }).catch(() => {});

  await runProcess(
    mergeConfig.ffmpegPath,
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      rawOutputFile
    ],
    mergeConfig.timeoutMs,
    logger,
    "FFmpeg scene concatenation"
  );

  const rawDuration = await ffprobeDuration(rawOutputFile, mergeConfig);
  const targetDuration = Number(mergeConfig.targetDurationSeconds);
  const shouldAdjustDuration = mergeConfig.adjustToTargetDuration
    && Number.isFinite(targetDuration)
    && Math.abs(rawDuration - targetDuration) > mergeConfig.durationToleranceSeconds;

  if (shouldAdjustDuration) {
    const scale = targetDuration / rawDuration;
    const hasAudio = await ffprobeHasAudio(rawOutputFile, mergeConfig);
    const args = [
      "-y",
      "-i",
      rawOutputFile
    ];

    if (hasAudio) {
      const tempo = rawDuration / targetDuration;
      args.push(
        "-filter_complex",
        `[0:v]setpts=${scale.toFixed(8)}*PTS[v];[0:a]atempo=${tempo.toFixed(8)}[a]`,
        "-map",
        "[v]",
        "-map",
        "[a]",
        "-c:a",
        "aac"
      );
    } else {
      args.push(
        "-filter:v",
        `setpts=${scale.toFixed(8)}*PTS`,
        "-an"
      );
    }

    args.push(
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outputFile
    );

    logger.warn(`Merged video duration is ${rawDuration.toFixed(2)}s; adjusting playback to ${targetDuration}s.`);
    await runProcess(mergeConfig.ffmpegPath, args, mergeConfig.timeoutMs, logger, "FFmpeg target-duration adjustment");
  } else {
    await fs.rename(rawOutputFile, outputFile);
  }

  const finalDuration = await ffprobeDuration(outputFile, mergeConfig);
  await assertVideoFile(outputFile, outputFile);
  await fs.rm(concatListPath, { force: true }).catch(() => {});
  await fs.rm(rawOutputFile, { force: true }).catch(() => {});

  logger.info(`Merged video saved: ${outputFile}`, {
    durationSeconds: Number(finalDuration.toFixed(3))
  });

  return {
    status: "created",
    file: outputFile,
    scene_files: sceneFiles,
    raw_duration_seconds: Number(rawDuration.toFixed(3)),
    duration_seconds: Number(finalDuration.toFixed(3)),
    target_duration_seconds: Number.isFinite(targetDuration) ? targetDuration : null,
    adjusted_to_target_duration: shouldAdjustDuration
  };
}

async function readReusableScript(scriptPath, logger, config) {
  if (!fsSync.existsSync(scriptPath)) {
    return null;
  }

  try {
    const script = await readJson(scriptPath);
    validateScript(script, config);
    logger.info(`Reusing existing script: ${scriptPath}`);
    return script;
  } catch (error) {
    logger.warn(`Existing script cannot be reused and will be regenerated: ${error.message}`);
    return null;
  }
}

function getPreviousSceneResults(script) {
  const results = new Map();
  if (!Array.isArray(script.video_generation)) {
    return results;
  }

  for (const result of script.video_generation) {
    if (result && Number.isFinite(Number(result.scene_number))) {
      results.set(Number(result.scene_number), result);
    }
  }

  return results;
}

async function buildResumedSceneResult(script, scene, outputDir, previousResults, logger) {
  const sceneNumber = Number(scene.scene_number);
  const sceneNumberText = String(sceneNumber).padStart(2, "0");
  const filePath = path.join(outputDir, `scene_${sceneNumberText}.mp4`);

  if (!await isValidVideoFile(filePath)) {
    if (fsSync.existsSync(filePath)) {
      logger.warn(`Existing scene ${sceneNumberText} is not a valid video and will be regenerated: ${filePath}`);
      await fs.unlink(filePath).catch(() => {});
    }
    return null;
  }

  const previous = previousResults.get(sceneNumber) || {};
  logger.info(`Skipping scene ${sceneNumberText}; valid video already exists.`);

  return {
    ...previous,
    error: undefined,
    status: "downloaded",
    file: filePath,
    prompt: previous.prompt || buildScenePrompt(script, scene),
    resumed: true
  };
}

async function isCompletedOutput(outputDir, config) {
  return await isValidVideoFile(getCompletedOutputPath(outputDir, config));
}

function createInitialBatchState(inputFile, topics, topicRuns, config) {
  const timestamp = nowIso();
  const sceneCount = getSceneCount(config);
  return {
    status: "pending",
    current_step: "pending",
    current_topic_index: null,
    created_at: timestamp,
    updated_at: timestamp,
    source_topic_file: inputFile,
    topic_count: topics.length,
    separator: config.topics?.separator || "blank-line",
    totals: {
      pending: topics.length,
      running: 0,
      completed: 0,
      skipped: 0,
      failed: 0
    },
    topics: topicRuns.map((topicRun) => ({
      topic_index: topicRun.index,
      topic_preview: topicRun.topic.split(/\r?\n/)[0]?.slice(0, 160) || "",
      output_dir: topicRun.outputDir,
      status: "pending",
      attempts: 0,
      started_at: null,
      finished_at: null,
      updated_at: timestamp,
      current_step: "pending",
      script_file: null,
      merged_video: null,
      output_video: null,
      error: null,
      debug_artifacts: [],
      scenes: Array.from({ length: sceneCount }, (_, sceneIndex) => ({
        scene_number: sceneIndex + 1,
        status: "pending",
        file: path.join(topicRun.outputDir, `scene_${String(sceneIndex + 1).padStart(2, "0")}.mp4`),
        updated_at: null,
        error: null,
        debug_artifacts: [],
        resumed: false
      }))
    }))
  };
}

function recomputeBatchTotals(batch) {
  const totals = {
    pending: 0,
    running: 0,
    completed: 0,
    skipped: 0,
    failed: 0
  };

  for (const topic of batch.topics) {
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
}

function getBatchTopic(batch, topicIndex) {
  const topic = batch.topics.find((item) => item.topic_index === topicIndex);
  if (!topic) {
    throw new Error(`Batch state is missing topic index ${topicIndex}.`);
  }
  return topic;
}

async function updateBatchTopic(batch, batchOutputDir, topicIndex, patch) {
  const topic = getBatchTopic(batch, topicIndex);
  const timestamp = nowIso();
  Object.assign(topic, patch, {
    updated_at: timestamp
  });
  batch.updated_at = timestamp;
  batch.current_topic_index = topicIndex;
  batch.current_step = topic.current_step || topic.status;
  recomputeBatchTotals(batch);
  await writeBatchJson(batchOutputDir, batch);
}

async function updateBatchScene(batch, batchOutputDir, topicIndex, sceneNumber, patch) {
  const topic = getBatchTopic(batch, topicIndex);
  const scene = topic.scenes.find((item) => item.scene_number === Number(sceneNumber));
  if (!scene) {
    throw new Error(`Batch state is missing scene ${sceneNumber} for topic ${topicIndex}.`);
  }

  const timestamp = nowIso();
  Object.assign(scene, patch, {
    updated_at: timestamp
  });
  topic.updated_at = timestamp;
  topic.current_step = `scene_${String(sceneNumber).padStart(2, "0")}_${scene.status}`;
  batch.updated_at = timestamp;
  batch.current_topic_index = topicIndex;
  batch.current_step = topic.current_step;
  recomputeBatchTotals(batch);
  await writeBatchJson(batchOutputDir, batch);
}

function buildLaunchOptions(config, outputDir) {
  const chrome = config.chrome || {};
  const args = [];
  if (chrome.profileDirectory) {
    args.push(`--profile-directory=${chrome.profileDirectory}`);
  }

  const options = {
    headless: chrome.headless === true,
    acceptDownloads: true,
    downloadsPath: path.join(outputDir, ".downloads"),
    slowMo: chrome.slowMoMs || 0,
    args
  };

  if (chrome.channel) {
    options.channel = chrome.channel;
  }

  if (chrome.executablePath) {
    options.executablePath = chrome.executablePath;
  }

  if (chrome.viewport === null) {
    options.viewport = null;
  } else if (chrome.viewport) {
    options.viewport = chrome.viewport;
  }

  return options;
}

async function processTopic(context, topic, topicInfo, config, logger, outputDir, inputFile, batchState) {
  await ensureDir(outputDir);
  const batchConfig = getBatchConfig(config);
  const scriptPath = path.join(outputDir, "script.json");
  const state = batchState || null;
  logger.info(`Starting topic ${topicInfo.index}/${topicInfo.total}.`, {
    outputDir,
    titlePreview: topic.split(/\r?\n/)[0]?.slice(0, 120) || ""
  });

  if (state) {
    const topicState = getBatchTopic(state.batch, topicInfo.index);
    await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
      status: "running",
      attempts: Number(topicState.attempts || 0) + 1,
      started_at: topicState.started_at || nowIso(),
      finished_at: null,
      current_step: "starting",
      output_dir: outputDir,
      error: null
    });
  }

  if (batchConfig.skipCompleted && await isCompletedOutput(outputDir, config)) {
    const completedOutput = {
      status: "exists",
      file: getCompletedOutputPath(outputDir, config)
    };
    logger.info(`Skipping topic ${topicInfo.index}/${topicInfo.total}; completed output already exists.`);
    if (state) {
      await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
        status: "skipped",
        reason: "completed",
        current_step: "skipped_completed",
        script_file: fsSync.existsSync(scriptPath) ? scriptPath : null,
        merged_video: getMergeConfig(config).enabled ? completedOutput : null,
        output_video: completedOutput,
        finished_at: nowIso(),
        error: null
      });
    }
    return {
      status: "skipped",
      reason: "completed",
      topic_index: topicInfo.index,
      topic_preview: topic.split(/\r?\n/)[0]?.slice(0, 160) || "",
      output_dir: outputDir,
      script_file: fsSync.existsSync(scriptPath) ? scriptPath : null,
      merged_video: getMergeConfig(config).enabled ? completedOutput : null,
      output_video: completedOutput
    };
  }

  let script = batchConfig.resume ? await readReusableScript(scriptPath, logger, config) : null;

  if (!script) {
    if (state) {
      await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
        status: "script_generating",
        current_step: "script_generating"
      });
    }
    const page = await context.newPage();
    try {
      script = await createScript(page, topic, config, logger);
    } catch (error) {
      const artifact = await saveDebugArtifacts(
        page,
        outputDir,
        `topic_${String(topicInfo.index).padStart(2, "0")}_script_generation`,
        error,
        config,
        logger
      ).catch((artifactError) => {
        logger.warn(`Could not save debug artifacts for script generation: ${artifactError.message}`);
        return null;
      });
      if (artifact) {
        error.debug_artifacts = [...(error.debug_artifacts || []), artifact];
      }
      throw error;
    } finally {
      await page.close().catch(() => {});
    }
  }

  script.generated_at = script.generated_at || nowIso();
  script.resumed_at = batchConfig.resume && fsSync.existsSync(scriptPath) ? nowIso() : undefined;
  script.source_topic_file = inputFile;
  script.topic_index = topicInfo.index;
  script.topic_count = topicInfo.total;
  script.source_topic = topic;
  const previousResults = getPreviousSceneResults(script);
  script.video_generation = [];

  await writeScriptJson(outputDir, script);
  logger.info(`Script saved: ${scriptPath}`);
  if (state) {
    await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
      status: "script_created",
      current_step: "script_created",
      script_file: scriptPath,
      title: script.title,
      error: null
    });
  }

  for (let sceneIndex = 0; sceneIndex < script.scenes.length; sceneIndex += 1) {
    const scene = script.scenes[sceneIndex];
    const resumedResult = batchConfig.resume
      ? await buildResumedSceneResult(script, scene, outputDir, previousResults, logger)
      : null;
    if (state) {
      await updateBatchScene(state.batch, state.outputDir, topicInfo.index, scene.scene_number, {
        status: resumedResult ? "resumed" : "running",
        error: null,
        resumed: Boolean(resumedResult)
      });
      await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
        status: "generating_scenes",
        current_step: `scene_${String(scene.scene_number).padStart(2, "0")}_${resumedResult ? "resumed" : "running"}`
      });
    }
    const result = resumedResult || await generateSceneVideo(context, script, scene, config, logger, outputDir);
    script.video_generation.push({
      scene_number: scene.scene_number,
      ...result
    });
    await writeScriptJson(outputDir, script);
    if (state) {
      await updateBatchScene(state.batch, state.outputDir, topicInfo.index, scene.scene_number, {
        status: result.status === "downloaded" ? "downloaded" : "failed",
        file: result.file,
        error: result.error || null,
        resumed: Boolean(result.resumed),
        debug_artifacts: result.debug_artifacts || []
      });
    }

    if (result.status !== "downloaded") {
      logger.warn(`Stopping topic after scene ${String(scene.scene_number).padStart(2, "0")} failed.`);
      break;
    }

    if (!resumedResult && sceneIndex < script.scenes.length - 1) {
      if (state && batchConfig.cooldownBetweenScenesMs > 0) {
        await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
          status: "cooldown",
          current_step: `cooldown_after_scene_${String(scene.scene_number).padStart(2, "0")}`
        });
      }
      await applyCooldown(batchConfig.cooldownBetweenScenesMs, logger, "scene");
    }
  }

  const allScenesDownloaded = script.video_generation.length === script.scenes.length
    && script.video_generation.every((result) => result.status === "downloaded");

  if (allScenesDownloaded) {
    if (getMergeConfig(config).enabled) {
      if (batchConfig.resume && await isCompletedOutput(outputDir, config)) {
        logger.info("Skipping merge; merged video already exists.");
        script.merged_video = {
          ...(script.merged_video || {}),
          status: "exists",
          file: getMergedOutputPath(outputDir, config),
          resumed: true
        };
      } else {
        if (state) {
          await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
            status: "merging",
            current_step: "merging"
          });
        }
        script.merged_video = await mergeSceneVideos(outputDir, config, logger);
      }
      script.output_video = script.merged_video;
      await writeScriptJson(outputDir, script);
      if (state) {
        await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
          status: "merged",
          current_step: "merged",
          merged_video: script.merged_video,
          output_video: script.output_video,
          finished_at: nowIso(),
          error: null
        });
      }
    } else {
      const clipFile = getClipOutputPath(outputDir);
      await assertVideoFile(clipFile, clipFile);
      script.merged_video = null;
      script.output_video = {
        status: "created",
        file: clipFile,
        scene_files: [clipFile],
        duration: getClipDuration(config),
        merged: false
      };
      await writeScriptJson(outputDir, script);
      if (state) {
        await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
          status: "completed",
          current_step: "completed",
          merged_video: null,
          output_video: script.output_video,
          finished_at: nowIso(),
          error: null
        });
      }
    }
  } else {
    logger.warn("Topic is incomplete because the required clip(s) were not downloaded.");
    if (state) {
      await updateBatchTopic(state.batch, state.outputDir, topicInfo.index, {
        status: "failed",
        current_step: "scene_generation_incomplete",
        finished_at: nowIso(),
        error: "The required clip(s) were not downloaded."
      });
    }
  }

  logger.info(`Topic ${topicInfo.index}/${topicInfo.total} completed.`);
  const finalTopicStatus = state ? getBatchTopic(state.batch, topicInfo.index).status : "completed";

  return {
    status: finalTopicStatus === "merged" ? "completed" : finalTopicStatus,
    topic_index: topicInfo.index,
    topic_preview: topic.split(/\r?\n/)[0]?.slice(0, 160) || "",
    output_dir: outputDir,
    script_file: scriptPath,
    merged_video: script.merged_video || null,
    output_video: script.output_video || null
  };
}

async function runMergeOnly(outputDir, config, logger) {
  const mergeDirs = await discoverMergeOnlyDirs(outputDir, config);
  if (mergeDirs.length === 0) {
    throw new Error(`No complete ${getSceneCount(config)}-scene set found in ${outputDir} or its direct child folders.`);
  }

  const results = [];
  for (const mergeDir of mergeDirs) {
    const mergeLogger = mergeDir === outputDir ? logger : createLogger(mergeDir);
    const scriptPath = path.join(mergeDir, "script.json");
    const script = fsSync.existsSync(scriptPath) ? await readJson(scriptPath) : {};
    const mergeResult = await mergeSceneVideos(mergeDir, config, mergeLogger);
    script.merged_video = mergeResult;
    await writeScriptJson(mergeDir, script);
    results.push({
      output_dir: mergeDir,
      merged_video: mergeResult
    });
  }

  if (mergeDirs.length > 1) {
    await writeBatchJson(outputDir, {
      generated_at: nowIso(),
      mode: "merge-only",
      outputs: results
    });
  }

  logger.info("Merge-only run completed.", {
    mergedCount: results.length
  });
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    printHelp();
    return;
  }

  const configPath = resolveFromCwd(args.configPath);
  const config = await readJson(configPath);
  const inputFile = resolveFromCwd(config.inputFile);
  const outputDir = resolveFromCwd(config.outputDir);

  await ensureDir(outputDir);
  const logger = createLogger(outputDir);
  logger.info(`Using config: ${configPath}`);

  if (args.mergeOnly) {
    await runMergeOnly(outputDir, config, logger);
    return;
  }

  logger.info(`Reading topic: ${inputFile}`);

  const inputText = await fs.readFile(inputFile, "utf8");
  if (!inputText.trim()) {
    throw new Error(`Input file is empty: ${inputFile}`);
  }

  const topics = splitTopics(inputText, config);
  if (topics.length === 0) {
    throw new Error(`Input file does not contain any topics: ${inputFile}`);
  }

  const useTopicFolders = topics.length > 1;
  logger.info(`Loaded ${topics.length} topic(s).`, {
    separator: config.topics?.separator || "blank-line",
    useTopicFolders
  });

  const batchConfig = getBatchConfig(config);
  const usedOutputNames = new Set();
  const topicRuns = topics.map((topic, index) => ({
    index: index + 1,
    topic,
    outputDir: useTopicFolders
      ? buildTopicOutputDir(outputDir, topic, index, usedOutputNames)
      : outputDir
  }));

  const batch = createInitialBatchState(inputFile, topics, topicRuns, config);
  const batchPath = await writeBatchJson(outputDir, batch);
  logger.info(`Batch state initialized: ${batchPath}`);

  const userDataDir = resolveFromCwd(config.chrome.userDataDir);
  const launchOptions = buildLaunchOptions(config, outputDir);
  logger.info("Launching Chrome with persistent profile.", {
    userDataDir,
    profileDirectory: config.chrome.profileDirectory,
    headless: launchOptions.headless
  });

  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);

  try {
    for (const topicRun of topicRuns) {
      const topic = topicRun.topic;
      const topicOutputDir = topicRun.outputDir;
      await ensureDir(topicOutputDir);
      const topicLogger = useTopicFolders ? createLogger(topicOutputDir) : logger;

      try {
        const result = await processTopic(
          context,
          topic,
          {
            index: topicRun.index,
            total: topics.length
          },
          config,
          topicLogger,
          topicOutputDir,
          inputFile,
          {
            batch,
            outputDir
          }
        );
        await updateBatchTopic(batch, outputDir, topicRun.index, {
          result
        });
      } catch (error) {
        const debugArtifacts = [...(error.debug_artifacts || [])];
        if (debugArtifacts.length === 0) {
          const artifact = await saveDebugArtifacts(
            null,
            topicOutputDir,
            `topic_${String(topicRun.index).padStart(2, "0")}_failure`,
            error,
            config,
            topicLogger
          ).catch((artifactError) => {
            topicLogger.warn(`Could not save topic failure debug artifact: ${artifactError.message}`);
            return null;
          });
          if (artifact) {
            debugArtifacts.push(artifact);
          }
        }
        const failed = {
          status: "failed",
          topic_index: topicRun.index,
          topic_preview: topic.split(/\r?\n/)[0]?.slice(0, 160) || "",
          output_dir: topicOutputDir,
          error: error.message,
          debug_artifacts: debugArtifacts
        };
        await updateBatchTopic(batch, outputDir, topicRun.index, {
          status: "failed",
          current_step: "failed",
          finished_at: nowIso(),
          error: error.message,
          debug_artifacts: debugArtifacts,
          result: failed
        });
        topicLogger.error(`Topic ${topicRun.index}/${topics.length} failed: ${error.message}`);
      }

      const topicState = getBatchTopic(batch, topicRun.index);
      if (topicRun.index < topics.length && topicState.status !== "skipped") {
        if (batchConfig.cooldownBetweenTopicsMs > 0) {
          batch.current_topic_index = topicRun.index;
          batch.current_step = `cooldown_after_topic_${topicRun.index}`;
          batch.updated_at = nowIso();
          recomputeBatchTotals(batch);
          await writeBatchJson(outputDir, batch);
        }
        await applyCooldown(batchConfig.cooldownBetweenTopicsMs, logger, "topic");
      }
    }

    const finalBatchPath = await writeBatchJson(outputDir, batch);
    logger.info(`Batch state saved: ${finalBatchPath}`);
    logger.info("Run completed.");
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(`[${nowIso()}] [ERROR] ${error.stack || error.message}`);
  process.exitCode = 1;
});
