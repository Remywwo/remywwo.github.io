/**
 * 本地视频理解工具。
 *
 * 把一段视频变成两份材料：**带时间码的转写**和**关键帧**。工具只做机械活，
 * 总结由模型自己读帧完成——画面语义必须由模型看，不能靠 OCR 猜。
 *
 * 两个面：
 *   - `video_understand` —— 模型侧工具，跑解析管线。
 *   - `video-understand`  —— 内嵌技能，把「怎么解析、怎么总结、坑在哪」写清楚。
 *
 * @module @local/dsh-video-understand
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Collect directories that may contain the `@deepseek-ai/*` packages.
 *
 * A bundle linked into the profile resolves bare specifiers against its own
 * realpath, which sits outside the installation and therefore cannot see the
 * harness packages, and `DSH_INSTALL_DIR` is only exported into shell calls —
 * not the Host process. The installation is located from the running
 * executable instead, with a walk up from the entry script for source layouts.
 * @returns Candidate `node_modules` directories, most specific first.
 */
function installRoots() {
  const roots = []
  const push = (dir) => {
    if (dir && !roots.includes(dir))
      roots.push(dir)
  }
  if (process.env.DSH_INSTALL_DIR) {
    // DSH_INSTALL_DIR is <installation>/node_modules/@deepseek-ai/dsh.
    push(dirname(dirname(process.env.DSH_INSTALL_DIR)))
  }
  if (process.resourcesPath)
    push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules'))
  if (process.execPath) {
    push(join(dirname(process.execPath), '..', 'Resources', 'app.asar', 'dsh', 'node_modules'))
  }
  let dir = process.argv[1] ? dirname(process.argv[1]) : ''
  for (let depth = 0; depth < 10 && dir && dir !== dirname(dir); depth += 1) {
    push(join(dir, 'node_modules'))
    dir = dirname(dir)
  }
  return roots
}

/** Package path of a shipped module, relative to a `node_modules` root. */
const SHIPPED_TOOLS = ['@deepseek-ai', 'dsh-tools', 'lib', 'index.js']
const SHIPPED_SCHEMA = ['@deepseek-ai', 'schemastery', 'lib', 'index.mjs']

/**
 * Import one shipped module by absolute path, then by bare specifier.
 * @param parts - Path segments below a `node_modules` root.
 * @param bare - Bare specifier used as the last resort.
 * @returns The imported namespace, or undefined when every attempt failed.
 */
async function loadShipped(parts, bare) {
  for (const root of installRoots()) {
    try {
      return await import(pathToFileURL(join(root, ...parts)).href)
    }
    catch {}
  }
  try {
    return await import(bare)
  }
  catch {}
  return undefined
}

/**
 * Load the runtime helpers this plugin needs from the installation.
 * @returns `defineTool` from dsh-tools, `Schema` from schemastery, and a
 *   failure description when either is unavailable.
 */
async function loadRuntime() {
  const [tools, schemastery] = await Promise.all([
    loadShipped(SHIPPED_TOOLS, '@deepseek-ai/dsh-tools'),
    loadShipped(SHIPPED_SCHEMA, '@deepseek-ai/schemastery'),
  ])
  const defineTool = typeof tools?.defineTool === 'function' ? tools.defineTool : undefined
  const Schema = schemastery?.default ?? schemastery
  const missing = []
  if (!defineTool)
    missing.push('@deepseek-ai/dsh-tools (defineTool)')
  if (typeof Schema?.object !== 'function')
    missing.push('@deepseek-ai/schemastery (Schema)')
  return {
    defineTool,
    Schema: typeof Schema?.object === 'function' ? Schema : undefined,
    failure: missing.length === 0 ? undefined : `无法定位 ${missing.join(' 和 ')}。`,
  }
}

// `export const Config` must be a schema at module evaluation, and a linked
// bundle cannot resolve the shipped packages as static imports, so the helpers
// are awaited before the exports are built. The Host loader supports this.
// eslint-disable-next-line antfu/no-top-level-await
const loaded = await loadRuntime()
const defineTool = loaded.defineTool
const Schema = loaded.Schema

/** Plugin name registered with the Loader. */
export const name = 'dsh-video-understand'

/** Host services this plugin consumes. */
export const inject = ['tools', 'skills']

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'scripts', 'video_understand.py')
const SKILL_FILE = join(HERE, 'skills', 'video-understand.md')

/** Default backend: the virtualenv the bundled setup script creates. */
const DEFAULT_VENV = join(homedir(), '.dsh', 'video-understand', 'venv', 'bin', 'python')

/**
 * Policy and limits for the video understanding plugin.
 * @typedef {object} Config
 * @property {string} [pythonPath] Interpreter that has mlx-whisper installed. Empty means auto-detect.
 * @property {string} [model] Whisper model repository used for transcription.
 * @property {string} [outDir] Root directory for parsed output. Empty means a `video-out` folder beside the source.
 * @property {number} [maxFrames] Keyframes extracted per video.
 * @property {number} [workers] Concurrent worker processes for a directory source. Keep at 2 or lower.
 * @property {string} [ffmpegPath] ffmpeg executable used for frame extraction and audio decoding.
 */

/** @type {Readonly<Required<Config>>} */
const CONFIG_DEFAULTS = Object.freeze({
  pythonPath: '',
  model: 'mlx-community/whisper-large-v3-turbo',
  outDir: '',
  maxFrames: 14,
  workers: 2,
  ffmpegPath: 'ffmpeg',
})

/**
 * Validated configuration schema; the Loader applies these defaults before
 * `apply` runs and rejects a malformed row instead of failing later.
 */
export const Config = Schema
  ? Schema.object({
    pythonPath: Schema.string().default(CONFIG_DEFAULTS.pythonPath).description('Interpreter that has mlx-whisper installed. Empty means auto-detect.'),
    model: Schema.string().default(CONFIG_DEFAULTS.model).description('Whisper model repository used for transcription.'),
    outDir: Schema.string().default(CONFIG_DEFAULTS.outDir).description('Root directory for parsed output. Empty means a video-out folder beside the source.'),
    maxFrames: Schema.natural().min(1).default(CONFIG_DEFAULTS.maxFrames).description('Keyframes extracted per video.'),
    workers: Schema.natural().min(1).default(CONFIG_DEFAULTS.workers).description('Concurrent worker processes for a directory source. Keep at 2 or lower.'),
    ffmpegPath: Schema.string().default(CONFIG_DEFAULTS.ffmpegPath).description('ffmpeg executable; ffprobe is read from the same directory.'),
  })
  : undefined

/**
 * Materialize and validate the plugin configuration.
 * @param {Config} config - Loader-provided configuration.
 * @returns {Required<Config>} Fully materialized policy.
 */
function resolveConfig(config) {
  const resolved = {
    pythonPath: typeof config?.pythonPath === 'string' ? config.pythonPath : CONFIG_DEFAULTS.pythonPath,
    model: typeof config?.model === 'string' && config.model ? config.model : CONFIG_DEFAULTS.model,
    outDir: typeof config?.outDir === 'string' ? config.outDir : CONFIG_DEFAULTS.outDir,
    maxFrames: Number.isFinite(config?.maxFrames) ? config.maxFrames : CONFIG_DEFAULTS.maxFrames,
    workers: Number.isFinite(config?.workers) ? config.workers : CONFIG_DEFAULTS.workers,
    ffmpegPath: typeof config?.ffmpegPath === 'string' && config.ffmpegPath
      ? config.ffmpegPath
      : CONFIG_DEFAULTS.ffmpegPath,
  }
  if (resolved.maxFrames <= 0)
    throw new Error('dsh-video-understand requires a positive maxFrames')
  if (resolved.workers <= 0)
    throw new Error('dsh-video-understand requires a positive workers')
  return resolved
}

/** Interpreter probe results keyed by requirement: 'asr' needs mlx-whisper, 'any' does not. */
const cachedPython = new Map()

/** Run a short command and resolve with its exit code and stdout. */
function probeCommand(cmd, args, timeoutMs = 20000) {
  return new Promise((res) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (d) => {
      out += String(d)
    })
    child.on('error', () => {
      clearTimeout(timer)
      res({ code: -1, out })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      res({ code: code ?? -1, out })
    })
  })
}

/**
 * Locate a usable interpreter.
 * @param config - Resolved plugin configuration.
 * @param needAsr - Whether the pipeline will transcribe; frame-only runs accept any interpreter.
 * @returns The interpreter path, or undefined when none qualifies.
 */
async function resolvePython(config, needAsr) {
  // The configured override is part of the key: editing pythonPath in the
  // patch layer must not keep reusing the interpreter probed before the edit.
  const cacheKey = `${needAsr ? 'asr' : 'any'}|${config.pythonPath}`
  if (cachedPython.has(cacheKey))
    return cachedPython.get(cacheKey) || undefined
  const probe = needAsr ? ['-c', 'import mlx_whisper'] : ['-c', '']
  const candidates = [config.pythonPath, DEFAULT_VENV, 'python3', 'python'].filter(Boolean)
  for (const candidate of candidates) {
    const { code } = await probeCommand(candidate, probe)
    if (code === 0) {
      cachedPython.set(cacheKey, candidate)
      return candidate
    }
  }
  cachedPython.set(cacheKey, '')
  return undefined
}

/** Resolve the transcription model, honouring a per-call override. */
function resolveModel(config, override) {
  return typeof override === 'string' && override ? override : config.model
}

/**
 * Apply the per-call overrides and reject values the pipeline cannot use.
 * @returns The effective limits, or a failure payload.
 */
function resolveLimits(config, args) {
  const maxFrames = args.maxFrames === undefined ? config.maxFrames : args.maxFrames
  const workers = args.workers === undefined ? config.workers : args.workers
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 400) {
    return { failure: failure('INVALID_ARGUMENT', 'maxFrames 必须是 1–400 之间的整数。') }
  }
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    return { failure: failure('INVALID_ARGUMENT', 'workers 必须是 1–8 之间的整数（建议 2 或更低）。') }
  }
  return { maxFrames, workers }
}

/** Failure payload shared by every exit path. */
function failure(code, message) {
  return { ok: false, code, message }
}

/**
 * Run the bundled Python pipeline.
 * @returns The parsed JSON summary, or a failure object.
 */
async function runPipeline(config, args, signal, needAsr) {
  const python = await resolvePython(config, needAsr)
  if (!python) {
    return failure(
      'BACKEND_MISSING',
      '未找到带 mlx-whisper 的 Python 解释器。运行本插件的 scripts/setup_backend.sh '
      + '安装后端，或在插件配置里指定 config.pythonPath。',
    )
  }
  const { code: ff } = await probeCommand(config.ffmpegPath, ['-version'])
  if (ff !== 0) {
    return failure('FFMPEG_MISSING', `无法执行 ${config.ffmpegPath}，请先安装 ffmpeg。`)
  }
  if (!existsSync(SCRIPT)) {
    return failure('SCRIPT_MISSING', `找不到解析脚本 ${SCRIPT}`)
  }

  return await new Promise((res) => {
    const child = spawn(python, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const onAbort = () => child.kill('SIGTERM')
    if (signal)
      signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d) => {
      stdout += String(d)
    })
    child.stderr.on('data', (d) => {
      stderr += String(d)
    })
    child.on('error', (err) => {
      if (signal)
        signal.removeEventListener('abort', onAbort)
      res(failure('SPAWN_FAILED', `无法启动解析进程：${err.message}`))
    })
    child.on('close', (exitCode) => {
      if (signal)
        signal.removeEventListener('abort', onAbort)
      const lastLine = stdout.trim().split('\n').filter(Boolean).pop()
      if (exitCode !== 0 || !lastLine) {
        const tail = stderr.trim().split('\n').slice(-8).join(' | ')
        res(failure('PIPELINE_FAILED', `解析失败（退出码 ${exitCode}）：${tail || '无输出'}`))
        return
      }
      try {
        res(JSON.parse(lastLine))
      }
      catch {
        res(failure('BAD_OUTPUT', `解析结果不是合法 JSON：${lastLine.slice(0, 200)}`))
      }
    })
  })
}

/** Shape of one video's entry in the tool output. */
const RESULT_PROPERTIES = {
  key: { type: 'string', required: true },
  source: { type: 'string', required: true },
  durationSec: { type: 'number', required: true },
  hasAudio: { type: 'boolean', required: true },
  width: { type: 'number' },
  height: { type: 'number' },
  sizeBytes: { type: 'number' },
  transcriptFile: { type: 'string' },
  transcriptTextFile: { type: 'string' },
  segmentCount: { type: 'number' },
  frameCount: { type: 'number' },
  framesDir: { type: 'string' },
  framePaths: { type: 'array', items: { type: 'string' } },
  frameTimestamps: { type: 'array', items: { type: 'number' } },
  manifestFile: { type: 'string' },
  warnings: { type: 'array', items: { type: 'string' } },
}

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    code: { type: 'string' },
    message: { type: 'string' },
    source: { type: 'string' },
    outDir: { type: 'string' },
    videoCount: { type: 'number' },
    totalDurationSec: { type: 'number' },
    results: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, properties: RESULT_PROPERTIES },
    },
  },
}

/**
 * Drop keys whose value is undefined or null.
 *
 * The tool registry validates the canonical value as lossless JSON, so an
 * absent field must be omitted rather than set to undefined, and a declared
 * optional property still rejects null.
 * @param value - Object that may carry empty members.
 * @returns The same shape with empty members removed.
 */
function compact(value) {
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined && item !== null)
      out[key] = item
  }
  return out
}

/**
 * Flatten the pipeline's per-video records into the tool's output shape.
 */
function toToolResult(summary) {
  const raw = summary.results ?? []
  // A directory batch reports counts and directories only: 40 videos times
  // 14 frames would flood the model with paths it cannot afford to read.
  const solo = raw.length === 1
  const results = raw.map((r) => {
    const frames = r.frames ?? []
    const video = r.meta?.video
    return compact({
      key: r.key,
      source: r.source,
      durationSec: r.meta?.duration_sec ?? 0,
      hasAudio: Boolean(r.meta?.has_audio),
      width: video?.width,
      height: video?.height,
      sizeBytes: r.meta?.size_bytes,
      transcriptFile: r.transcript_file,
      transcriptTextFile: r.transcript_text_file,
      segmentCount: r.segment_count,
      frameCount: frames.length,
      framesDir: frames.length > 0 ? dirname(frames[0].path) : undefined,
      framePaths: solo && frames.length > 0 ? frames.map(f => f.path) : undefined,
      frameTimestamps: solo && frames.length > 0 ? frames.map(f => f.timestamp) : undefined,
      manifestFile: r.manifest_file,
      warnings: r.warnings ?? [],
    })
  })
  return compact({
    ok: true,
    source: summary.source,
    outDir: summary.outDir,
    videoCount: summary.videoCount ?? results.length,
    totalDurationSec: summary.totalDurationSec ?? 0,
    results,
  })
}

/** Model-facing rendering of one canonical value. */
function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const TOOL_DESCRIPTION
  = 'Parse a video into a timestamped transcript and keyframes, locally and without cloud services. '
  + 'Use it when the user asks what a video, lecture, recording, or webinar contains, or asks for a '
  + 'summary, notes, or an outline of one. The source may be a video file, a directory of videos, or '
  + 'an http(s) URL. The tool only transcribes and samples frames: read the returned frame paths with '
  + 'an image-reading tool to understand the visuals, and read the transcript for the spoken content. '
  + 'A directory source is processed with low concurrency and can take a long time; the result is '
  + 'resumable, so an interrupted run keeps everything already finished. A failure returns ok:false '
  + 'with a code and message instead of throwing.'

/**
 * Build the model-facing tool definition.
 */
function videoUnderstandTool(config) {
  return defineTool({
    name: 'video_understand',
    description: TOOL_DESCRIPTION,
    parameters: {
      source: {
        type: 'string',
        required: true,
        description: 'Absolute path to a video file, a directory containing videos, or an http(s) URL.',
      },
      mode: {
        type: 'string',
        enum: ['probe', 'transcribe', 'frames', 'all'],
        description: 'What to produce. "probe" only reads metadata and is fast; "transcribe" writes the '
          + 'transcript; "frames" writes keyframes; "all" does both. Default "all".',
      },
      lang: {
        type: 'string',
        enum: ['zh', 'en', 'auto'],
        description: 'Speech language for transcription. "auto" lets the model detect it. Default "zh".',
      },
      model: {
        type: 'string',
        description: 'Whisper model repository, e.g. "mlx-community/whisper-large-v3-turbo". '
          + 'Use a larger model for accuracy on long or noisy audio.',
      },
      maxFrames: {
        type: 'number',
        description: 'Keyframes to extract per video, 1-400. Default 14.',
      },
      workers: {
        type: 'number',
        description: 'Concurrent processes for a directory source, 1-8. Keep at 2 or lower: higher '
          + 'values crash the local GPU backend. Default 2.',
      },
      outDir: {
        type: 'string',
        description: 'Output root for transcripts, frames, and manifests. Defaults to a "video-out" '
          + 'folder beside the source, or in the working directory for an http(s) URL.',
      },
      force: {
        type: 'boolean',
        description: 'Ignore existing manifests and parse again. Default false.',
      },
    },
    output: { schema: TOOL_OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec) {
      const limits = resolveLimits(config, args)
      if (limits.failure)
        return limits.failure
      const model = resolveModel(config, args.model)
      const cli = [
        '--source',
        args.source,
        '--mode',
        args.mode ?? 'all',
        '--lang',
        args.lang ?? 'zh',
        '--model',
        model,
        '--max-frames',
        String(limits.maxFrames),
        '--workers',
        String(limits.workers),
        '--ffmpeg',
        config.ffmpegPath,
      ]
      if (args.outDir)
        cli.push('--outdir', args.outDir)
      else if (config.outDir)
        cli.push('--outdir', config.outDir)
      if (args.force === true)
        cli.push('--force')

      const mode = args.mode ?? 'all'
      const needAsr = mode === 'transcribe' || mode === 'all'
      const raw = await runPipeline(config, cli, exec?.signal, needAsr)
      if (raw && raw.ok === false)
        return raw
      return toToolResult(raw)
    },
  })
}

/**
 * Register the tool and the embedded skill.
 */
export function apply(ctx, config = {}) {
  if (typeof defineTool !== 'function') {
    throw new TypeError(`dsh-video-understand: ${loaded.failure}`)
  }
  const effective = resolveConfig(config)
  ctx.effect(() => ctx.tools.register(videoUnderstandTool(effective)))

  if (existsSync(SKILL_FILE)) {
    const content = readFileSync(SKILL_FILE, 'utf8')
    ctx.effect(() => ctx.skills.register({
      name: 'video-understand',
      description: 'Parse a video into a transcript and keyframes, then summarize what it teaches. '
        + 'Covers local setup, the transcribe-then-look workflow, and the failure modes of OCR, '
        + 'scene detection, and GPU concurrency.',
      whenToUse: 'Use when summarizing or extracting the content of a video, lecture, recording, '
        + 'webinar, or screen capture.',
      source: 'bundled',
      resourceBase: { kind: 'directory', path: HERE },
      content,
      path: SKILL_FILE,
    }))
  }
}
