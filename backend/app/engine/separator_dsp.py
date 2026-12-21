from __future__ import annotations

from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

from .base import BaseStemSeparator, ProgressCallback, StemSeparationResult


class FastDspStemSeparator(BaseStemSeparator):
    """Fast pure-CPU stem separator using multi-scale Harmonic-Percussive Source Separation (HPSS).

    Produces clean `drums.wav` and `no_drums.wav` stems in seconds on CPU,
    with identical file contract so Demucs or other neural models can be swapped seamlessly.
    """

    name = "dsp"

    def is_available(self) -> bool:
        return True

    def separate(
        self,
        input_wav: Path,
        output_dir: Path,
        on_progress: ProgressCallback | None = None,
    ) -> StemSeparationResult:
        if on_progress:
            on_progress(30, "使用快速 CPU DSP 進行打擊樂／伴奏分離…")

        y, sr = sf.read(str(input_wav), always_2d=True, dtype="float32")
        # y shape: (samples, channels)
        n_channels = y.shape[1]
        drums_ch = np.zeros_like(y)
        no_drums_ch = np.zeros_like(y)

        for ch in range(n_channels):
            sig = y[:, ch]
            S = librosa.stft(sig, n_fft=2048, hop_length=512)
            # Soft Wiener-style HPSS with higher margin for cleaner drum isolation
            H, P = librosa.decompose.hpss(S, kernel_size=(31, 31), power=2.0, margin=(1.4, 2.2))
            # Reconstruct exact residual so drums + no_drums ≈ original
            drums_sig = librosa.istft(P, hop_length=512, length=len(sig))
            no_drums_sig = sig - drums_sig
            drums_ch[:, ch] = drums_sig
            no_drums_ch[:, ch] = no_drums_sig
            if on_progress:
                pct = 35 + int((ch + 1) / n_channels * 25)
                on_progress(pct, f"DSP 聲道分離 ({ch + 1}/{n_channels})…")

        drums_wav = output_dir / "drums.wav"
        no_drums_wav = output_dir / "no_drums.wav"
        sf.write(str(drums_wav), np.clip(drums_ch, -1.0, 1.0), sr, subtype="PCM_16")
        sf.write(str(no_drums_wav), np.clip(no_drums_ch, -1.0, 1.0), sr, subtype="PCM_16")

        if on_progress:
            on_progress(66, "快速 DSP 分軌完成")

        return StemSeparationResult(
            original_wav=input_wav,
            drums_wav=drums_wav,
            no_drums_wav=no_drums_wav,
            engine_name=self.name,
        )
