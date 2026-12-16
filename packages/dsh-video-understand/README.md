# Video understanding

A DeepSeek Harness bundle that turns a video into material the model can summarize.

## What it provides

- **`video_understand`** — a model-facing tool. Given a video file, a folder of videos, or an
  http(s) URL, it writes a timestamped transcript, sampled keyframes, and a manifest next to the
  source, and returns the paths. A URL source is downloaded with `curl` and parsed into
  `video-out/` in the working directory, because the temporary download directory is deleted.
- **`video-understand`** — an embedded skill that documents the workflow and the failure modes
  (OCR on stylized slides, scene-detection thresholds, GPU concurrency limits, model choice).

The tool does the mechanical work. The summary comes from the model reading the returned frames
with an image-reading tool and cross-checking them against the transcript.

## Backend

The tool needs `ffmpeg` and a Python with `mlx-whisper` installed:

```bash
bash scripts/setup_backend.sh
```

That creates `~/.dsh/video-understand/venv`, installs the dependencies, and pre-downloads the
model. The plugin auto-detects that interpreter; override it with `config.pythonPath` in
`cordis.patch.yml`.

On Apple Silicon, `mlx-whisper` runs at roughly 16x realtime per process. Keep
`config.workers` at 2 or lower: more concurrent processes crash the local GPU backend.

URL sources additionally need `curl`, which ships with macOS and most Linux distributions.

## Privacy

Everything runs on this machine: no audio, frames, or transcripts are sent anywhere. An http(s)
URL source is downloaded to this machine, and the first backend setup downloads the Whisper model
from Hugging Face. Both are inbound.

## Configuration

| Key          | Default                                | Meaning                                                          |
| ------------ | -------------------------------------- | ---------------------------------------------------------------- |
| `pythonPath` | `""`                                   | Interpreter with mlx-whisper. Empty means auto-detect.           |
| `model`      | `mlx-community/whisper-large-v3-turbo` | Whisper model repository.                                        |
| `outDir`     | `""`                                   | Output root. Empty means a `video-out` folder beside the source. |
| `maxFrames`  | `14`                                   | Keyframes per video.                                             |
| `workers`    | `2`                                    | Concurrent processes for a folder source.                        |
| `ffmpegPath` | `ffmpeg`                               | ffmpeg executable; ffprobe is read from the same directory.      |

## Direct script use

The pipeline also runs standalone:

```bash
python scripts/video_understand.py --source /path/to/video.mp4 --mode all --lang zh
```

It prints a JSON summary on stdout and progress on stderr. `--source` accepts a file, a folder,
or an http(s) URL. Output is resumable: a folder run skips videos that already have a
`manifest.json`, and `--force` parses again. `--ffmpeg` points both `ffmpeg` and `ffprobe` at a
specific build.
