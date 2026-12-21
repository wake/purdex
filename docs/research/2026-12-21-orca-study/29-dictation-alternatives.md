# 29：不用系統內建的語音聽寫，有沒有做得起來的方案

2026-12-21｜可行性研究（只查資料，沒有安裝、下載或執行任何模型）

## 1. 結論

1. **沒有足夠證據顯示任何開源模型在「繁體中文夾雜英文技術名詞」上明顯好過系統內建**：公開評測全都沒有拿 Apple 的聽寫當對照組，也沒有一份評測用到我們這種「中文句子夾指令與檔名」的語料。所以現在不該直接選一個方案開工，應先做第 4 節那個一小時的驗證。
2. 若驗證通過，候選排序是：**Qwen3-ASR-0.6B**（Apache-2.0、約 0.9B 參數、有 MLX 移植）、**Breeze-ASR-25**（聯發科為台灣口音與中英夾雜特調、Apache-2.0，但是 Whisper large-v2 底，約 1.5B 參數，較重）；SenseVoice-Small 速度快但授權是非標準條款，且傾向簡體。
3. 跑的位置建議 (b)：操作機錄 16 kHz 音訊，經 tailnet 送到一台較強主機上的小型 HTTP 轉寫服務；模型第一次請求才載入、閒置幾分鐘後釋放。air19（Intel）與 iPhone 都不必自己跑模型。放 mlab（共用）還是 air26，沒有負載數據，要實測。
4. 代價：多一個轉寫服務行程（載入時約 1 至 2 GB，來源是社群數字，未實測）、麥克風權限、可能要簡轉繁；雲端方案（約每小時 $0.04 至 $1）品質多半較穩，但語音要離開機器，需使用者另外同意。
5. 若一小時驗證顯示候選模型的技術名詞錯誤數沒有明顯少於系統聽寫，就明講不做。

## 2. 判準與環境

- 最重要：繁體輸出下，中英夾雜（「把 daemon 的 control mode 那張 PR merge 掉」）的辨識正確率。
- 次要：不常駐吃數 GB；Intel 的 air19 不跑模型；隱私預設不外送；整合成本。
- 機器：mlab（M4，16 GB，共用）、air26（Apple Silicon）、air19（Intel，macOS 14，弱）、iPhone，全在 tailnet。
- orca 的做法（研究 26）：Electron utilityProcess 內跑 transcribe-cpp（GGUF，Metal），模型從 HuggingFace 下載並驗 sha256，SenseVoice Small 約 253 MB、Whisper Large v3 Turbo 約 886 MB，VAD 停頓分段插入，浮標顯示，有「卸載模型」。orca 沒有繁體處理，也沒有量測記憶體與延遲。

## 3. 選項比較

「中英夾雜」欄只寫實際找到的證據；沒有找到就寫沒有。

| 選項 | 中英夾雜品質（證據） | 繁體輸出 | 大小／記憶體／速度 | 串流 | 授權 | 整合 |
|---|---|---|---|---|---|---|
| Whisper large-v3（含 turbo）stock | 論文指出 large-v3 零樣本在句內中英切換表現不理想 [1]；turbo 沒有找到獨立夾雜評測 | 傾向簡體，語言碼分不出繁簡，prompt 技巧在 large-v3 上無效 [2]；常見做法是事後轉換 | WhisperKit 檔案 turbo 3.1 GB、壓縮版 954 MB（LibriSpeech WER 2.47）[3]；M 系列即時率沒有找到可靠數字；Intel 沒有找到資料 | whisper.cpp／WhisperKit 可分段偽串流 | 本次未查證 | whisper.cpp 子行程或 HTTP、WhisperKit（Swift） |
| Breeze-ASR-25（Whisper large-v2 微調） | ASCEND 混合語料 17.74，對照 stock large-v2 的 21.14（廠商自報，指標標示不清）[4]；MediaTek 宣稱夾雜提升 56%（廠商自報）[4] | 針對台灣國語，模型卡未明寫輸出為繁體，待驗證 | 約 1.5B 參數；有 MLX（fp16、5bit）、GGML、CTranslate2 社群轉檔 [4]；速度、記憶體沒有找到 | 非原生串流 | Apache-2.0 [4] | whisper.cpp（GGML）或 mlx-whisper |
| Qwen3-ASR-0.6B／1.7B | 第三方論文（2026-04）：1.7B 在 CS-Dialogue 5.44、ASCEND 10.87，Fun-ASR-nano 為 5.37、11.91（CER／WER 混合指標）[5]；0.6B 沒有找到夾雜數字 | 頁面未說明；只有 CV-zh-tw WER 5.59（0.6B）[6]；需實測 | 約 0.9B 參數；MLX 4bit 約 400 至 680 MB、8bit 約 1 GB；M4 Max 約 22 倍即時（社群數字）[6][7] | 官方支援，但只在 vLLM 後端（Mac 上不適用）[6]；Mac 用分段 | Apache-2.0 [6] | MLX 社群套件（Python）、CoreML 轉檔；包成 HTTP 服務 |
| SenseVoice-Small | CS-Dialogue 論文：零樣本在其測試模型中最佳，微調後 CER 3.34、MER 4.99；同論文的 Whisper 是 large-v2，指標不同，不能直接比 [8] | 傾向簡體（研究 26 的判斷，本次未找到直接證據） | 約 253 MB（orca 數字）；Xeon CPU 上 RTF 0.058；OpenASR 自家 runtime 在 M1 上 RTF 0.18 [9][10] | 非串流（整句） | FunASR Model License（非 OSI，有可修改條款，第三方解讀）[9] | sherpa-onnx、transcribe-cpp |
| Fun-ASR（阿里，nano 與大模型） | nano 數字見上列 [5]；大模型沒有找到與 Qwen3-ASR 同表的比較 | 未查到 | 未查到 | 未查到 | 未查到 | 未查到 |
| Parakeet、Moonshine | 沒有找到中文支援或夾雜資料（orca 目錄把 Parakeet 標為歐洲多語） | 不適用 | 不適用 | 有英文串流版 | 未查 | 不列入候選 |
| 雲端：Groq 代跑 Whisper large-v3-turbo | 同 Whisper，沒有獨立夾雜評測 | 同 Whisper | 約 $0.04／小時 [11] | 分段上傳 | 服務條款 | HTTP |
| 雲端：OpenAI gpt-4o-transcribe | 沒有找到獨立夾雜評測 | 未驗證 | 官方為 token 計價（$2.5／$10 每百萬 token）；第三方估算約 $0.006／分鐘 [12] | 有 | 服務條款 | HTTP |
| 雲端：ElevenLabs Scribe v3 | 沒有找到夾雜評測 | 未查 | 約 $0.20／小時，即時 $0.22（第三方整理）[11] | 有即時 | 服務條款 | HTTP／WebSocket |
| 雲端：Deepgram Nova-3 | 沒有找到夾雜評測 | 未查 | 約 $0.26／小時（批次，第三方整理）[11] | 有 | 服務條款 | WebSocket |
| 雲端：Google Chirp | 沒有找到夾雜評測 | 未查 | 約 $0.96／小時（標準）[11] | 有 | 服務條款 | gRPC／REST |
| 雲端：Azure | 本次沒有查到 | 未查 | 未查 | 未查 | 未查 | 未查 |

## 4. 建議的接法與一小時驗證

### 接法（若驗證通過）

- **錄音**：操作機 App 取 16 kHz 單聲道 PCM（Electron 用 AudioWorklet，iOS 用 AVAudioEngine）。需新增麥克風權限（目前 entitlements 沒有）。
- **傳送**：經 tailnet POST 音訊片段（按住說話放開、或停頓分段）到獨立的轉寫服務，回傳文字。不把模型載進 daemon 核心。
- **載入與釋放**：第一次請求時載入，閒置約 5 分鐘卸載；沒在用時佔用應為零。載入時的記憶體要實測，上表只有社群估計。
- **位置**：air19 與 iPhone 一律走遠端；air26 可本機或遠端；mlab 是共用機，放不放要先看負載。
- **繁體**：若輸出為簡體，加 OpenCC。用只轉字形的設定（`s2t`）；連用詞一起改的 `s2twp` 可能動到技術名詞，要用第 4 節句子測。
- **介面**：輸入框旁一個麥克風按鈕（按住說話），聽寫中顯示小浮標，不加說明文字。

### 一小時驗證

1. 自己錄 20 句（每句 5 至 15 秒，16 kHz wav），例：
   - 「把 daemon 的 control mode 那張 PR merge 掉」
   - 「幫我在 spa/src/lib 底下找 useTerminal 的 hook」
   - 「跑 pnpm run build 然後看 vitest 有沒有紅」
   - 「這個 worktree 的 branch 要 rebase 到 origin main」
   - 「把 CLAUDE.md 裡面 tmux 那段改成 pdx msg send」
   - 另加 15 句日常指令，含檔名、縮寫、版本號。
2. 對照組：同一批句子用 macOS 系統聽寫逐句念一次，記下輸出。
3. 候選：在 air26 上（一次只跑一個模型）用 Qwen3-ASR-0.6B 的 MLX 版與 Breeze-ASR-25 的 MLX 版轉寫同一批 wav，計時，並用 Activity Monitor 看記憶體峰值。
4. 評分：人工逐句數「錯的技術名詞數」「錯字數」「是否出簡體」。
5. 判斷：候選的技術名詞錯誤數比系統聽寫少一半以上，且繁體可接受（或簡轉繁後可接受），才進入開發；否則結案不做。

## 5. 風險與沒有查到的事

- 沒有找到任何把 Apple 系統聽寫與開源模型放在一起比的公開評測；表中的夾雜數字來自不同語料、不同指標，只能當方向。
- Breeze-ASR-25 的數字是廠商自報；SenseVoice 論文與 Whisper 的比較版本不同。
- Qwen3-ASR 的繁體輸出行為、0.6B 的夾雜數字、Mac 上的串流（官方只支援 vLLM）沒有找到。
- M 系列實際即時率與記憶體只有社群數字；Intel Mac（air19）沒有找到任何資料，建議不在上面跑。
- Fun-ASR 大模型、Moonshine、Azure 與各雲端的夾雜表現沒有查到。
- 雲端價格來自第三方整理，日期不一致；OpenAI 官方是 token 計價，採用前要看官方頁面。
- SenseVoice 的 FunASR Model License 要自己讀；Qwen3-ASR 與 Breeze 為 Apache-2.0。
- iOS 端本次沒有深入評估；可走「送 tailnet 主機轉寫」這條，iOS 原始碼不在本機。
- 搜尋結果為二手摘要，我只直接讀了 Qwen3-ASR-0.6B 與 Breeze-ASR-26 兩個模型頁。

## 6. 來源（2026-12-21 查閱）

1. Whisper on Mandarin-English CS，arXiv 2401.00273：https://arxiv.org/html/2401.00273v1
2. Whisper 討論 #277：https://github.com/openai/whisper/discussions/277
3. WhisperKit：https://huggingface.co/argmaxinc/whisperkit-coreml ／ https://arxiv.org/abs/2507.10860
4. Breeze ASR 25：https://huggingface.co/MediaTek-Research/Twister ／ https://www.mediatek.com/zh-tw/press-room/mediatek-research-unveils-mr-breeze-asr-25-an-open-source-ai-model-for-taiwanese-speech ／ https://huggingface.co/BRlin/Breeze-ASR-25-mlx-fp16
5. arXiv 2604.08003：https://arxiv.org/pdf/2604.08003 ；Qwen3-ASR 報告 https://arxiv.org/html/2601.21337 ；Fun-ASR 報告 https://arxiv.org/html/2509.12508v3
6. Qwen3-ASR-0.6B：https://huggingface.co/Qwen/Qwen3-ASR-0.6B
7. https://github.com/moona3k/mlx-qwen3-asr/ ／ https://www.mintlify.com/OminiX-ai/OminiX-MLX/asr/qwen3-asr
8. CS-Dialogue，arXiv 2502.18913：https://arxiv.org/pdf/2502.18913
9. SenseVoice：https://huggingface.co/FunAudioLLM/SenseVoiceSmall ／ https://huggingface.co/OpenASR/sensevoice-small
10. FunASR benchmark：https://modelscope.github.io/FunASR/benchmark.html
11. 價格（第三方）：https://diyai.io/ai-tools/speech-to-text/speech-to-text-api-pricing/ ／ https://soniox.com/compare/stt/pricing ／ https://resources.rework.com/tools/ai-data-infra/best-speech-to-text-apis-2026
12. OpenAI：https://developers.openai.com/api/docs/models/gpt-4o-transcribe ／ https://perkstack.co/blog/cheapest-gpt-4o-transcribe-api
13. orca 研究 26（本 repo）：`docs/research/2026-12-21-orca-study/26-link-preview-predictive-echo-dictation.md`
