# DrumSync Studio (本機版)

完整本機端多軌鼓譜轉譜、去鼓伴奏、變速跟練與 11 鼓件譜面編輯工作站（免線上帳號、免金流、無曲庫與匯出限制）。

## 核心功能

- **雙模式可插拔轉譜與分軌引擎**（統一輸出 `original.m4a`、`drums.m4a`、`no_drums.m4a`、`sync_map.json`、`score.musicxml`、`score.mid`）
  - **Demucs 神經網路分軌 (`demucs`)**：`yt-dlp` + `ffmpeg` + Meta `demucs -n htdemucs --two-stems=drums`
  - **快速 CPU DSP 分軌 (`dsp`)**：`librosa` 諧波／打擊樂分離（HPSS），純 CPU 秒速完成
  - **節拍追蹤與 11 鼓件辨識**：偵測 BPM 曲線、小節拍號與 11 鼓件（`kick`, `snare`, `snare_rim`, `hihat`, `hihat_open`, `ride`, `ride_bell`, `cymbal`, `tom`, `tom2`, `floor_tom`），辨識重音、鬼音與 Flam
- **多軌 Web Audio 練習播放器**
  - 原曲／純鼓／去鼓伴奏即時平衡混音推桿
  - `SoundTouchJS` 變速不變調（`0.5×` – `1.5×`，含微調滑桿與快捷鍵 `-`/`+`）
  - 內建 11 聲部 `OfflineAudioContext` 鼓組合成器（支援 `原音` / `譜＋伴奏` / `獨奏鼓譜` 與 `tanh` `WaveShaper` 軟限幅）
  - 節拍器（4 分／8 分細分與獨立音量）、預備拍（Count-In）、藍牙延遲補償（`±300 ms`）與 A–B 小節循環練習
  - YouTube 靜音同步影片窗格（`youtube-nocookie.com`）
- **OpenSheetMusicDisplay + 完整 11 鼓件編輯器**
  - 譜面即時移動播放遊標線、自動捲動跟隨、點擊任意小節跳轉編輯、`Shift+點擊` 快速框選 A–B 循環
  - 每拍獨立格線切換（16 分、三連音、六連音、32 分）與變體循環（Hi-Hat 閉合↔開放、Ride↔Bell、Snare↔Rim↔Flam）
  - 快速填入（全開、八分音符、正拍、反拍、全刪）、復原／重做（`Ctrl+Z` / `Ctrl+Shift+Z`）、複製／貼上小節
  - 記號工具：重音、鬼音括號、Flam、Roll 1–3、Drag、力度（`pp`–`ff`、漸強／漸弱）、段落標記、拍號、BPM 校準（`÷2`/`×2`）、Swing、強制換行、隱藏空白小節
- **反覆摺疊與多格式匯出**
  - 支援反覆記號、一二房（1st/2nd Ending）與單小節 `%` Simile 摺疊
  - 匯出無浮水印 A4 向量 PDF（`jsPDF` + `svg2pdf.js`）、直接列印（`@media print`）、MusicXML（MuseScore / Guitar Pro）、MIDI（Channel 10）

## 個人電腦安裝與啟動

### 事前需求
- **Python 3.10+**
- **Node.js 20+**（同時供前端建置與 `yt-dlp` JS 挑戰解算使用）
- **FFmpeg**（macOS: `brew install ffmpeg`；Ubuntu/Debian: `sudo apt install ffmpeg`；Windows: `winget install Gyan.FFmpeg`）

### macOS / Linux 一鍵安裝與啟動
```bash
git clone https://github.com/Damaydu/drumsync-studio.git
cd drumsync-studio
chmod +x setup.sh start.sh
./setup.sh
./start.sh
```

啟動後於瀏覽器開啟 `http://127.0.0.1:8000` 即可使用（首次啟動會自動產生內建 116 BPM 示範曲）。

### Windows (PowerShell) 安裝與啟動
```powershell
git clone https://github.com/Damaydu/drumsync-studio.git
cd drumsync-studio

python -m venv backend\.venv
backend\.venv\Scripts\pip install -r backend\requirements.txt
backend\.venv\Scripts\pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
backend\.venv\Scripts\pip install demucs

npm --prefix frontend install
npm --prefix frontend run build

cd backend
.\.venv\Scripts\uvicorn app.main:app --host 127.0.0.1 --port 8000
```

> **YouTube 下載提示**：在個人電腦（住宅 IP）且安裝了 Node.js / Deno 時，`yt-dlp` 通常可直接下載。如遇特定影片需登入驗證，可點選畫面右上角「匯入 YT Cookies」上傳 Netscape 格式的 `cookies.txt`（存放於 `data/cookies.txt`，不會被 Git 追蹤）。

## 抽換自訂 AI 模型

所有分軌與轉譜介面定義於 `backend/app/engine/base.py`（`BaseStemSeparator`、`BaseDrumTranscriber`），只需實作對應介面並於 `backend/app/engine/pipeline.py` 註冊即可無痛替換模型，前端與譜面格式完全不需更動。
