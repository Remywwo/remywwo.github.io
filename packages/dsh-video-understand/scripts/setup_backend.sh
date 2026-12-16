#!/usr/bin/env bash
# 一次性安装本地视频解析后端。
#
#   bash scripts/setup_backend.sh
#
# 做的事：在 ~/.dsh/video-understand/venv 建一个独立虚拟环境，装 ffmpeg(若缺)、
# mlx-whisper、pillow、numpy。插件会自动探测这个解释器。
set -euo pipefail

VENV="${DSH_VIDEO_VENV:-$HOME/.dsh/video-understand/venv}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> 虚拟环境: $VENV"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "==> 未找到 ffmpeg，正在安装（Homebrew）"
  if command -v brew >/dev/null 2>&1; then
    brew install ffmpeg
  else
    echo "错误：需要先自行安装 ffmpeg（macOS: brew install ffmpeg）" >&2
    exit 1
  fi
fi

if [ ! -x "$VENV/bin/python" ]; then
  echo "==> 创建虚拟环境"
  python3 -m venv "$VENV"
fi

echo "==> 安装 Python 依赖"
"$VENV/bin/pip" install --quiet --upgrade pip
"$VENV/bin/pip" install --quiet "mlx-whisper" "numpy" "pillow"

echo "==> 预下载模型（首次约 1.5GB）"
HF_HOME="${HF_HOME:-$HOME/.cache/huggingface}" \
  "$VENV/bin/python" - <<'PY'
import mlx_whisper, time
model = "mlx-community/whisper-large-v3-turbo"
t = time.time()
mlx_whisper.transcribe  # noqa: B018  确保模块可用
from huggingface_hub import snapshot_download
snapshot_download(model)
print(f"模型 {model} 就绪，用时 {time.time() - t:.0f}s")
PY

echo
echo "完成。插件会自动使用这个解释器。"
echo "如需更换模型或路径，可在本插件的 cordis.patch.yml 里改 config.pythonPath / config.model。"
