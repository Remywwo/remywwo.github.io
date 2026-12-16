#!/usr/bin/env python3
"""
通用视频解析管线（本地，无云端依赖）。

对每个视频产出：
  - 元数据 / 轨道信息
  - 语音转写（带时间戳分段）
  - 关键帧（场景切分 + 均匀采样兜底），供多模态模型直接读图

用法:
  python video_understand.py --source <文件|目录|URL> [选项]

输出：最后一行是 JSON 结果，其余是进度日志（走 stderr）。

设计要点（均为实测踩坑后的结论，勿轻易改动）:
  * 每个 worker 严格限线程：torch/mlx 默认按核数开线程，多进程并行时
    会出现严重线程超订（实测 load 飙到 219，几乎无产出）。
  * Metal 编译器在多进程并发下会瞬时崩溃（Unable to reach
    MTLCompilerService），属可重试错误，故默认 worker=2 并带退避重试。
  * 场景检测阈值 0.25 对"同色系换场"会整段漏检，降到 0.05，并用
    均匀采样兜底（实测同背景换字幕 0 切分点时仍能覆盖全片）。
  * 音轨必须校验时长：被强杀的 ffmpeg 会留下截断的 wav，静默丢内容。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".flv", ".wmv", ".mpeg", ".mpg"}
DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo"
LIMIT_THREADS = ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                 "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS")

# Resolved from --ffmpeg before any work starts; ffprobe is derived from it.
FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kw)


def positive_int(value: str) -> int:
    """argparse type for a count that must be at least 1."""
    try:
        parsed = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"需要一个正整数，收到 {value!r}") from None
    if parsed < 1:
        raise argparse.ArgumentTypeError(f"需要一个正整数，收到 {value!r}")
    return parsed


def configure_ffmpeg(ffmpeg_path: str) -> None:
    """Point both binaries at the configured ffmpeg, keeping ffprobe beside it."""
    global FFMPEG, FFPROBE
    FFMPEG = ffmpeg_path or "ffmpeg"
    directory, base = os.path.split(FFMPEG)
    probe = base.replace("ffmpeg", "ffprobe")
    if probe == base:
        FFPROBE = "ffprobe"
    else:
        FFPROBE = os.path.join(directory, probe) if directory else probe


def url_key(url: str) -> str:
    """Stable output-directory name for a URL source."""
    parsed = urllib.parse.urlparse(url)
    stem = os.path.splitext(os.path.basename(parsed.path))[0] or "video"
    raw = f"{parsed.netloc}-{stem}"
    key = re.sub(r"[^0-9A-Za-z._-]+", "-", raw).strip("-._")
    return (key or "video")[:80]


# --------------------------------------------------------------------------- 探测

def probe(path: Path) -> dict:
    out = run([FFPROBE, "-v", "error", "-print_format", "json",
               "-show_format", "-show_streams", str(path)]).stdout
    data = json.loads(out)
    v = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    fps = None
    if v:
        try:
            num, den = v.get("r_frame_rate", "25/1").split("/")
            fps = round(int(num) / int(den), 3) if int(den) else None
        except (ValueError, ZeroDivisionError):
            fps = None
    return {
        "duration_sec": round(float(data["format"].get("duration", 0)), 2),
        "size_bytes": int(data["format"].get("size", 0)),
        "has_video": v is not None,
        "has_audio": a is not None,
        "video": None if not v else {
            "codec": v.get("codec_name"),
            "width": v.get("width"),
            "height": v.get("height"),
            "fps": fps,
        },
        "audio": None if not a else {
            "codec": a.get("codec_name"),
            "channels": a.get("channels"),
            "sample_rate": a.get("sample_rate"),
        },
    }


# --------------------------------------------------------------------------- 关键帧

def scene_timestamps(path: Path, threshold: float) -> list[float]:
    """用 ffmpeg 场景分数找镜头切换点。"""
    proc = subprocess.run(
        [FFMPEG, "-v", "error", "-i", str(path),
         "-filter:v", f"select='gt(scene,{threshold})',metadata=print:file=-",
         "-an", "-f", "null", "-"],
        capture_output=True, text=True)
    ts = [float(m) for m in re.findall(r"pts_time:([0-9.]+)", proc.stdout)]
    return sorted({round(t, 2) for t in ts})


def uniform_samples(duration: float, n: int) -> list[float]:
    if duration <= 0 or n <= 0:
        return []
    step = duration / (n + 1)
    return [round(step * (i + 1), 2) for i in range(n)]


def pick_timestamps(scenes: list[float], duration: float, max_frames: int) -> list[float]:
    """场景切换点优先；不足则用均匀采样补齐；始终包含开头。"""
    picks = [0.0] + [t for t in scenes if 0.5 < t < duration - 0.5]
    if len(picks) < max_frames:
        filler = uniform_samples(duration, max_frames - len(picks))
        picks = sorted(set(picks + [f for f in filler if f not in picks]))
    if len(picks) > max_frames:
        step = len(picks) / max_frames
        picks = [picks[int(i * step)] for i in range(max_frames)]
    return sorted({round(p, 2) for p in picks})


def extract_frames(path: Path, timestamps: list[float], outdir: Path) -> list[dict]:
    outdir.mkdir(parents=True, exist_ok=True)
    frames = []
    for i, ts in enumerate(timestamps):
        out = outdir / f"frame_{i:03d}_{ts:.2f}.jpg"
        subprocess.run(
            [FFMPEG, "-y", "-v", "error", "-ss", f"{ts:.3f}", "-i", str(path),
             "-frames:v", "1", "-q:v", "3", str(out)],
            capture_output=True)
        if out.exists() and out.stat().st_size > 0:
            frames.append({"index": i, "timestamp": ts, "path": str(out)})
    return frames


# --------------------------------------------------------------------------- 音频与转写

def extract_audio(path: Path, out: Path) -> bool:
    proc = subprocess.run(
        [FFMPEG, "-y", "-v", "error", "-i", str(path),
         "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(out)],
        capture_output=True, text=True)
    return proc.returncode == 0 and out.exists() and out.stat().st_size > 0


def audio_duration(path: Path) -> float:
    try:
        out = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout
        return float(out.strip() or 0)
    except ValueError:
        return 0.0


def transcribe(wav: Path, model: str, language: str | None) -> list[dict]:
    import torch
    torch.set_num_threads(1)
    import mlx_whisper
    last: Exception | None = None
    for attempt in range(4):
        try:
            result = mlx_whisper.transcribe(
                str(wav), path_or_hf_repo=model, language=language, verbose=None)
            break
        except Exception as exc:  # Metal 瞬时崩溃等可重试错误
            last = exc
            log(f"  转写重试 {attempt + 1}/4: {type(exc).__name__}")
            time.sleep(5 * (attempt + 1))
    else:
        raise last  # type: ignore[misc]
    segs = []
    for s in result.get("segments", []):
        text = (s.get("text") or "").strip()
        if text:
            segs.append({
                "start": round(float(s.get("start", 0)), 2),
                "end": round(float(s.get("end", 0)), 2),
                "text": text,
            })
    return segs


# --------------------------------------------------------------------------- 单视频

def key_for(path: Path, root: Path) -> str:
    try:
        rel = path.relative_to(root)
    except ValueError:
        rel = Path(path.name)
    return "__".join(rel.parts).rsplit(".", 1)[0]


def satisfies(data: dict, mode: str) -> bool:
    """Whether an existing manifest already holds what this mode asks for."""
    if not isinstance(data, dict) or not data.get("meta"):
        return False
    if mode == "probe":
        return True
    has_transcript = bool(data.get("transcript_file"))
    has_frames = bool(data.get("frames"))
    has_audio = bool(data.get("meta", {}).get("has_audio"))
    # 无音轨的视频没有可转写的内容，不该因为缺 transcript 就被判定为未完成。
    transcribed = has_transcript or not has_audio
    if mode == "transcribe":
        return transcribed
    if mode == "frames":
        return has_frames
    return has_frames and transcribed


def process_one(video: Path, args, outroot: Path, root: Path,
                source_label: str | None = None, key_override: str | None = None) -> dict:
    for var in LIMIT_THREADS:
        os.environ[var] = "1"
    key = key_override or key_for(video, root)
    outdir = outroot / key
    manifest_path = outdir / "manifest.json"
    previous: dict = {}
    if manifest_path.exists():
        try:
            previous = json.loads(manifest_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            previous = {}
        if not args.force and satisfies(previous, args.mode):
            previous["cached"] = True
            return previous

    meta = probe(video)
    result: dict = {
        "source": source_label or str(video),
        "key": key,
        "meta": meta,
        "transcript_file": None,
        "frames": [],
        "warnings": [],
        # 复用上次已完成的成果，避免换 mode 时重跑
        "transcript_text_file": previous.get("transcript_text_file"),
        "segment_count": previous.get("segment_count"),
    }
    if args.mode == "probe":
        outdir.mkdir(parents=True, exist_ok=True)
        # probe 只补元数据：--force 时也不清掉已完成的转写和帧记录。
        if previous:
            for field in ("transcript_file", "transcript_text_file", "frames",
                          "frame_count", "segment_count", "scene_count"):
                if field in previous:
                    result[field] = previous[field]
            result["warnings"] = list(dict.fromkeys(
                list(previous.get("warnings") or []) + result["warnings"]))
        result["manifest_file"] = str(manifest_path)
        manifest_path.write_text(json.dumps(result, ensure_ascii=False, indent=1),
                                 encoding="utf-8")
        return result
    if not meta["has_video"]:
        result["warnings"].append("没有视频轨，只有音频")

    if args.mode in ("transcribe", "all") and meta["has_audio"]:
        wav = outdir / "audio.wav"
        outdir.mkdir(parents=True, exist_ok=True)
        if extract_audio(video, wav):
            got, want = audio_duration(wav), meta["duration_sec"]
            if want and got < want * 0.9:
                result["warnings"].append(
                    f"音轨时长 {got:.0f}s 明显短于视频 {want:.0f}s，可能被截断")
            lang = args.lang if args.lang and args.lang != "auto" else None
            segs = transcribe(wav, args.model, lang)
            wav.unlink(missing_ok=True)
            (outdir / "transcript.json").write_text(
                json.dumps({"source": str(video), "segments": segs},
                           ensure_ascii=False, indent=1), encoding="utf-8")
            lines = [f"[{int(s['start']) // 60:02d}:{int(s['start']) % 60:02d}] {s['text']}"
                     for s in segs]
            (outdir / "transcript.txt").write_text("\n".join(lines), encoding="utf-8")
            result["transcript_file"] = str(outdir / "transcript.json")
            result["transcript_text_file"] = str(outdir / "transcript.txt")
            result["segment_count"] = len(segs)
        else:
            result["warnings"].append("音轨提取失败，跳过转写")
    elif args.mode in ("transcribe", "all"):
        result["warnings"].append("无音轨，跳过转写")

    if args.mode in ("frames", "all") and meta["has_video"]:
        scenes = scene_timestamps(video, args.scene_threshold)
        stamps = pick_timestamps(scenes, meta["duration_sec"], args.max_frames)
        frames = extract_frames(video, stamps, outdir / "frames")
        result["frames"] = frames
        result["frame_count"] = len(frames)
        result["scene_count"] = len(scenes)

    outdir.mkdir(parents=True, exist_ok=True)
    result["manifest_file"] = str(manifest_path)
    manifest_path.write_text(json.dumps(result, ensure_ascii=False, indent=1),
                             encoding="utf-8")
    return result


# --------------------------------------------------------------------------- 批处理

def collect_sources(source: str, root: Path) -> list[Path]:
    p = Path(source).expanduser()
    if p.is_dir():
        files = sorted(f for f in p.rglob("*")
                       if f.is_file() and f.suffix.lower() in VIDEO_EXTS)
        return files
    return [p.resolve()]


def emit_summary(source: str, outroot: Path, results: list[dict]) -> int:
    """Print the JSON summary the Host parses and report success."""
    results.sort(key=lambda r: r["key"])
    summary = {
        "ok": True,
        "source": source,
        "outDir": str(outroot),
        "videoCount": len(results),
        "totalDurationSec": round(sum(r["meta"]["duration_sec"] for r in results), 1),
        "results": results,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="本地视频解析：转写 + 关键帧")
    ap.add_argument("--source", required=True,
                    help="视频文件、包含视频的目录，或 http(s) URL")
    ap.add_argument("--mode", default="all",
                    choices=["probe", "transcribe", "frames", "all"])
    ap.add_argument("--lang", default="zh", help="zh / en / auto（auto=自动检测）")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--max-frames", type=positive_int, default=14)
    ap.add_argument("--scene-threshold", type=float, default=0.05)
    ap.add_argument("--workers", type=positive_int, default=2,
                    help="批处理并发进程数，默认 2；调高会触发 Metal 编译器崩溃")
    ap.add_argument("--ffmpeg", default="ffmpeg",
                    help="ffmpeg 可执行文件；ffprobe 默认取同目录下的同名程序")
    ap.add_argument("--outdir", default="", help="输出根目录，默认 <source上级>/video-out")
    ap.add_argument("--force", action="store_true", help="忽略已有结果重新解析")
    args = ap.parse_args()
    configure_ffmpeg(args.ffmpeg)

    if args.mode in ("transcribe", "all"):
        try:
            import mlx_whisper  # noqa: F401
        except ImportError:
            log("错误：未找到 mlx_whisper。请先运行本插件的 scripts/setup_backend.sh "
                "或执行 pip install mlx-whisper。若只需要关键帧，用 --mode frames。")
            return 3

    source = args.source
    download_dir = None
    key_override = None
    if source.startswith(("http://", "https://")):
        if shutil.which("curl") is None:
            log("错误：URL 源需要 curl，但 PATH 中没有找到它。")
            return 5
        # 输出必须落在临时下载目录之外，否则清掉下载目录时会把产物一起删掉。
        outroot = (Path(args.outdir).expanduser().resolve() if args.outdir
                   else Path.cwd() / "video-out")
        key_override = url_key(source)
        manifest_path = outroot / key_override / "manifest.json"
        if manifest_path.exists() and not args.force:
            try:
                previous = json.loads(manifest_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                previous = {}
            if satisfies(previous, args.mode):
                log(f"命中已有结果，跳过下载：{manifest_path}")
                previous["cached"] = True
                return emit_summary(source, outroot, [previous])
        download_dir = tempfile.mkdtemp(prefix="vid_")
        local = Path(download_dir) / "download.mp4"
        log(f"下载视频 -> {local}")
        try:
            run(["curl", "-L", "--fail", "-sS", "-o", str(local), source])
        except subprocess.CalledProcessError:
            log("下载失败")
            shutil.rmtree(download_dir, ignore_errors=True)
            return 4
        root = local.parent
        files = [local]
    else:
        p = Path(source).expanduser().resolve()
        if not p.exists():
            log(f"错误：路径不存在 {p}")
            return 2
        root = p if p.is_dir() else p.parent
        files = collect_sources(source, root)
        outroot = (Path(args.outdir).expanduser().resolve() if args.outdir
                   else (root if root.is_dir() else root.parent) / "video-out")

    if not files:
        log("没有找到视频文件")
        if download_dir:
            shutil.rmtree(download_dir, ignore_errors=True)
        return 2
    outroot.mkdir(parents=True, exist_ok=True)

    results: list[dict] = []
    if len(files) == 1:
        results.append(process_one(files[0], args, outroot, root,
                                   source_label=source, key_override=key_override))
    else:
        log(f"批处理 {len(files)} 个视频，workers={args.workers}")
        done = 0
        with ProcessPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futs = {pool.submit(process_one, f, args, outroot, root): f for f in files}
            for fut in as_completed(futs):
                done += 1
                try:
                    r = fut.result()
                    results.append(r)
                    log(f"[{done}/{len(files)}] {r['key']} "
                        f"{r['meta']['duration_sec'] / 60:.1f}min "
                        f"transcript={'y' if r.get('transcript_file') else 'n'} "
                        f"frames={r.get('frame_count', 0)}")
                except Exception as exc:
                    log(f"[{done}/{len(files)}] 失败 {futs[fut].name}: "
                        f"{type(exc).__name__} {exc}")

    emit_summary(source, outroot, results)
    if download_dir:
        shutil.rmtree(download_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
