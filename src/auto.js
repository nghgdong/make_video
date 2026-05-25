import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_CONFIG_PATH = "config.local.json";
const AUTO_CONFIG_PATH = path.join("output", "auto-config.json");
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p"]);
const ALLOWED_DURATIONS = new Set(["6s", "10s"]);
const LONG_SCENE_COUNT = 6;

function parseArgs(argv) {
  const args = {
    configPath: DEFAULT_CONFIG_PATH,
    clipMode: "short"
  };

  for (let i = 2; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--config" && argv[i + 1]) {
      args.configPath = argv[i + 1];
      i += 1;
    } else if (value.startsWith("--config=")) {
      args.configPath = value.slice("--config=".length);
    } else if (value === "--long") {
      args.clipMode = "long";
    } else if (value === "--short") {
      args.clipMode = "short";
    } else if (value === "--resolution" && argv[i + 1]) {
      args.resolution = argv[i + 1];
      i += 1;
    } else if (value.startsWith("--resolution=")) {
      args.resolution = value.slice("--resolution=".length);
    } else if (value === "--duration" && argv[i + 1]) {
      args.duration = argv[i + 1];
      i += 1;
    } else if (value.startsWith("--duration=")) {
      args.duration = value.slice("--duration=".length);
    } else if (value === "--dry-run") {
      args.dryRun = true;
    } else if (value === "--help" || value === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }

  return args;
}

function printHelp() {
  console.log("Usage: npm run auto -- [--short|--long] [--resolution 720p] [--duration 10s] [--dry-run]");
  console.log("       npm run auto:long");
  console.log("       npm run auto:short");
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

function durationSeconds(duration) {
  const match = String(duration).match(/^(\d+)s$/i);
  return match ? Number(match[1]) : 10;
}

function sceneCountForMode(clipMode) {
  return clipMode === "long" ? LONG_SCENE_COUNT : 1;
}

function assertOptions(config) {
  const resolution = config.video?.resolution || "720p";
  const duration = config.video?.duration || "10s";

  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    throw new Error("Resolution must be 480p or 720p.");
  }
  if (!ALLOWED_DURATIONS.has(duration)) {
    throw new Error("Duration must be 6s or 10s.");
  }
}

async function writeAutoConfig(args) {
  const configPath = path.resolve(process.cwd(), args.configPath);
  const config = await readJson(configPath);
  const sceneCount = sceneCountForMode(args.clipMode);
  const duration = args.duration || config.video?.duration || "10s";
  const resolution = args.resolution || config.video?.resolution || "720p";
  const targetDurationSeconds = sceneCount * durationSeconds(duration);

  config.video = {
    ...(config.video || {}),
    resolution,
    duration,
    sceneCount
  };
  config.merge = {
    ...(config.merge || {}),
    enabled: args.clipMode === "long",
    outputFile: `clip_${targetDurationSeconds}s.mp4`,
    targetDurationSeconds
  };
  config.batch = {
    ...(config.batch || {}),
    resume: true,
    skipCompleted: true
  };

  assertOptions(config);

  await fs.mkdir(path.dirname(AUTO_CONFIG_PATH), { recursive: true });
  await fs.writeFile(AUTO_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return AUTO_CONFIG_PATH;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    printHelp();
    return;
  }

  const autoConfigPath = await writeAutoConfig(args);
  if (args.dryRun) {
    console.log(`Auto config written: ${autoConfigPath}`);
    return;
  }

  const child = spawn(process.execPath, ["src/index.js", "--config", autoConfigPath], {
    cwd: process.cwd(),
    stdio: "inherit",
    windowsHide: false
  });

  child.on("exit", (code, signal) => {
    process.exit(signal ? 1 : code ?? 1);
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
