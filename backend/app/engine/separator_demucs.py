from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path

from .base import BaseStemSeparator, ProgressCallback, StemSeparationResult


class DemucsStemSeparator(BaseStemSeparator):
    """Real neural stem separation using Meta Demucs (htdemucs --two-stems=drums)."""

    name = "demucs"

    def __init__(self, model_name: str = "htdemucs") -> None:
        self.model_name = model_name

    def is_available(self) -> bool:
        try:
            import demucs.separate  # noqa: F401
            import torch  # noqa: F401
            return True
        except Exception:
            return False

    def separate(
        self,
        input_wav: Path,
        output_dir: Path,
        on_progress: ProgressCallback | None = None,
    ) -> StemSeparationResult:
        if on_progress:
            on_progress(28, f"使用 Demucs ({self.model_name}) 進行神經網路分軌…")

        demucs_out = output_dir / "_demucs_tmp"
        demucs_out.mkdir(parents=True, exist_ok=True)

        cmd = [
            sys.executable,
            "-m",
            "demucs",
            "-n",
            self.model_name,
            "--two-stems=drums",
            "-o",
            str(demucs_out),
            str(input_wav),
        ]

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
        )
        output_chunks: list[str] = []
        buf = ""
        last_pct = -1
        assert proc.stdout is not None
        while True:
            raw = proc.stdout.read(256)
            if not raw:
                break
            text = raw.decode("utf-8", errors="replace")
            buf += text
            parts = re.split(r"[\r\n]+", buf)
            buf = parts[-1]
            for seg in parts[:-1]:
                s = seg.strip()
                if not s:
                    continue
                output_chunks.append(s)
                m = re.search(r"(\d{1,3})%\|", s)
                if m and on_progress:
                    p = min(100, int(m.group(1)))
                    if p != last_pct:
                        last_pct = p
                        mapped = 28 + int(p * 0.37)
                        on_progress(min(65, mapped), f"Demucs 神經網路分軌中 ({p}%)…")

        if buf.strip():
            output_chunks.append(buf.strip())

        ret = proc.wait()
        if ret != 0:
            tail = "\n".join(output_chunks[-10:])
            raise RuntimeError(f"Demucs 分軌失敗 (exit {ret}): {tail}")

        stem_dir = demucs_out / self.model_name / input_wav.stem
        src_drums = stem_dir / "drums.wav"
        src_no_drums = stem_dir / "no_drums.wav"
        if not src_drums.exists() or not src_no_drums.exists():
            raise RuntimeError(f"Demucs 輸出檔缺失：{stem_dir}")

        drums_wav = output_dir / "drums.wav"
        no_drums_wav = output_dir / "no_drums.wav"
        shutil.move(str(src_drums), str(drums_wav))
        shutil.move(str(src_no_drums), str(no_drums_wav))
        shutil.rmtree(demucs_out, ignore_errors=True)

        if on_progress:
            on_progress(66, "Demucs 鼓聲／去鼓分軌完成")

        return StemSeparationResult(
            original_wav=input_wav,
            drums_wav=drums_wav,
            no_drums_wav=no_drums_wav,
            engine_name=self.name,
        )
