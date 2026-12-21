from __future__ import annotations

import json
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ProgressCallback = Callable[[int, str], None]

YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "youtu.be",
    "www.youtu.be",
}


def extract_youtube_id(url: str) -> str | None:
    url = url.strip()
    if not url:
        return None
    patterns = [
        r"(?:youtube\.com/watch\?(?:.*&)?v=)([A-Za-z0-9_-]{11})",
        r"(?:youtu\.be/)([A-Za-z0-9_-]{11})",
        r"(?:youtube\.com/(?:shorts|embed|live|v)/)([A-Za-z0-9_-]{11})",
        r"(?:youtube-nocookie\.com/embed/)([A-Za-z0-9_-]{11})",
    ]
    for pat in patterns:
        m = re.search(pat, url)
        if m:
            return m.group(1)
    return None


@dataclass
class AudioMetadata:
    title: str
    duration_ms: int
    sample_rate: int
    channels: int
    youtube_id: str | None = None
    source_url: str | None = None


def check_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def check_ytdlp() -> bool:
    try:
        import yt_dlp  # noqa: F401
        return True
    except ImportError:
        return shutil.which("yt-dlp") is not None


def probe_audio(path: Path) -> tuple[int, int, int]:
    """Return (duration_ms, sample_rate, channels) using ffprobe."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=sample_rate,channels,duration:format=duration",
        "-of",
        "json",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(res.stdout)
    fmt_dur = data.get("format", {}).get("duration")
    streams = data.get("streams") or [{}]
    st = streams[0]
    dur_s = float(st.get("duration") or fmt_dur or 0.0)
    sr = int(st.get("sample_rate") or 44100)
    ch = int(st.get("channels") or 2)
    return int(round(dur_s * 1000)), sr, ch


def convert_to_wav(input_path: Path, output_wav: Path, sample_rate: int = 44100) -> Path:
    """Decode any audio/video file to 44.1kHz stereo PCM WAV."""
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(input_path),
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        str(sample_rate),
        "-ac",
        "2",
        str(output_wav),
    ]
    subprocess.run(cmd, capture_output=True, check=True)
    return output_wav


def encode_to_m4a(input_wav: Path, output_m4a: Path, bitrate: str = "192k") -> Path:
    """Encode WAV stem to AAC M4A (with faststart for browser streaming)."""
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(input_wav),
        "-c:a",
        "aac",
        "-b:a",
        bitrate,
        "-movflags",
        "+faststart",
        str(output_m4a),
    ]
    subprocess.run(cmd, capture_output=True, check=True)
    return output_m4a


def _detect_js_runtimes() -> dict[str, dict[str, str | None]]:
    runtimes: dict[str, dict[str, str | None]] = {}
    for name in ("deno", "node", "bun"):
        found = shutil.which(name)
        if found:
            runtimes[name] = {"path": found}
    return runtimes


def _find_cookies_file() -> str | None:
    import os

    env_path = os.environ.get("DRUMSYNC_YTDLP_COOKIES", "").strip()
    if env_path and Path(env_path).is_file():
        return env_path
    default_cookies = Path(__file__).resolve().parent.parent.parent.parent / "data" / "cookies.txt"
    if default_cookies.is_file():
        return str(default_cookies)
    return None


def download_youtube_audio(
    url: str,
    work_dir: Path,
    on_progress: ProgressCallback | None = None,
) -> tuple[Path, AudioMetadata]:
    """Download audio from a YouTube URL via yt-dlp and convert to stereo 44.1kHz WAV."""
    import yt_dlp

    yt_id = extract_youtube_id(url)
    out_tpl = str(work_dir / "yt_source.%(ext)s")

    def hook(d: dict) -> None:
        if not on_progress:
            return
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            dl = d.get("downloaded_bytes") or 0
            if total > 0:
                pct = min(20, int(dl / total * 20))
                on_progress(pct, f"下載 YouTube 音訊 ({int(dl/total*100)}%)")

    ydl_opts: dict = {
        "format": "bestaudio[ext=m4a]/bestaudio/best",
        "outtmpl": out_tpl,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [hook],
    }
    js_runtimes = _detect_js_runtimes()
    if js_runtimes:
        ydl_opts["js_runtimes"] = js_runtimes
    cookiefile = _find_cookies_file()
    if cookiefile:
        ydl_opts["cookiefile"] = cookiefile

    if on_progress:
        on_progress(2, "取得 YouTube 影片資訊…")

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            title = info.get("title") or f"YouTube {yt_id or 'Track'}"
            yt_id = yt_id or info.get("id")
            downloaded = Path(ydl.prepare_filename(info))
    except Exception as exc:
        msg = str(exc)
        if "403" in msg or "Forbidden" in msg or "Sign in to confirm" in msg:
            raise RuntimeError(
                "YouTube 拒絕此雲端主機 IP 下載音訊（HTTP 403 Forbidden / 需住宅 IP 或登入驗證）。"
                "建議直接改用下方「上傳音訊／影片檔」（MP3 / M4A / WAV / FLAC / MP4），"
                "或將專案下載至個人電腦（住宅 IP）執行，必要時可於 data/cookies.txt 放入自己的 YouTube cookies。"
            ) from exc
        raise

    if not downloaded.exists():
        candidates = list(work_dir.glob("yt_source.*"))
        if not candidates:
            raise RuntimeError("yt-dlp 下載完成但找不到音檔")
        downloaded = candidates[0]

    if on_progress:
        on_progress(22, "轉檔為標準音訊格式…")

    wav_path = work_dir / "original.wav"
    convert_to_wav(downloaded, wav_path)
    duration_ms, sr, ch = probe_audio(wav_path)
    return wav_path, AudioMetadata(
        title=title,
        duration_ms=duration_ms,
        sample_rate=sr,
        channels=ch,
        youtube_id=yt_id,
        source_url=url,
    )
