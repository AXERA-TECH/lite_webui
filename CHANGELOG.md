# Changelog

All notable changes to Lite WebUI are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.1] - 2027-01-01

### Changed

- **Server-Backed Decode Aggregate Throughput (`∑ per-slot tg`)**: Multi-user concurrency HUD and Ladder Sweep chart now display server-backed decode aggregate throughput (`avgPerUserTps × slots`) as the primary headline metric so throughput stays immune to TTFT, browser UI jank, and network jitter, while keeping end-to-end effective throughput (`wallAggTps`, including TTFT & tail) visible alongside it in the HUD subtitle, ladder summary table, and JSON/CSV exports.

### Fixed

- Unconditionally prefer relay server-measured `serverWallElapsedMs` / `serverElapsedMs` when positive so browser main-thread delays can never inflate end-to-end wall-clock measurements.

## [1.4.0] - 2027-01-01

### Added

- **Multi-User Concurrency Lab (`单人对话 | 多用户并发`)**: Dedicated workspace to benchmark and demonstrate 1–16 concurrent streaming slots side by side in an adaptive live card grid (with full-answer modal viewer, per-slot TTFT / tok/s / token count / DFlash2 acceptance rate, and live 4-card Wall-Clock / Avg-per-User / TTFT P50·P95 / Progress HUD).
- **True 16-Way Concurrent Multiplexed SSE Transport**: Automatic relay resolution (`?relay=` URL override → auto-derived ax-model-manager `/api/v1/concurrent-stream` → same-origin Vite `/lw-concurrent-stream` middleware → direct browser `fetch()` fallback) to bypass the browser HTTP/1.1 6-connection-per-origin limit, plus automatic `GET /slots` detection and URL deep-link support (`?mode=concurrent&parallel=16&relay=...`).
- **5 Built-in 16-Slot Preset Packs & Prompt Editor**: `综合办公混合` (16 heterogeneous daily/business tasks), `DFlash2 极限峰值 (Maclaurin 16 路)`, `多 Agent 研发并发 (Coding & Tools)`, `共享长文档 RAG (Prefix Cache ~2.2K tok)`, and `单题广播 / 自定义导入` (JSON/TXT import + Prompt Library quick-fill).
- **Ladder Scalability Sweep (`1→4→8→16`) & Report Export**: Automated stepped concurrency sweep with dual-axis SVG throughput/latency chart, summary comparison table, and JSON/CSV export, plus `清空 / 重置 / 刷新` toolbar controls and unlimited `Max Tokens` default (`不限`).

### Changed

- Removed `Temp` override from the multi-user concurrency toolbar so requests inherit the server's Greedy (`temperature=0`) fast path cleanly (matching single-chat behavior and preventing accidental `fused lm_head` / `topk_fast` degradation).

### Fixed

- Fixed 16-tile live Markdown + KaTeX rendering jank via time-budgeted round-robin `rAF` scheduling (`<= 10 ms/frame`), O(1) streaming tail preview windowing, CSS `contain: layout style paint` isolation, and batched scroll updates.
- Fixed instantaneous peak throughput spikes by bucketing rolling throughput samples to `>= 100 ms` intervals with a `>= 500 ms` window guard.

## [1.3.4] - 2026-12-19

### Added

- Auto-detect multimodal (vision/video/audio) capabilities from llama-server `/v1/models` (`architecture.input_modalities` / `capabilities`) and `/props` (`modalities`), plus Qwen4/VL model heuristics (while keeping explicit user overrides highest priority).
- Bundle `pdfjs-dist` CMaps and standard fonts locally in `dist/pdfjs/` (and dev middleware) for offline LAN extraction of CJK and academic PDFs.
- Support common paper and source code extensions (`.tex`, `.bib`, `.py`, `.c`, `.cpp`, `.h`, `.js`, `.ts`, `.html`, `.svg`, `.sh`, `.rs`, `.go`, `.java`, `.sql`, etc.) in document uploads.

### Fixed

- Fixed `fixLiteralEscapes()` corrupting LaTeX commands starting with `\n`/`\t` (`\nabla`, `\neq`, `\nu`, `\theta`, `\times`, `\text`, `\tau`, `\to`, `\tilde`, `\top`, `\tanh`, `\tfrac`, etc.) and Windows file paths.
- Fixed `convertAltMathDelimiters()` rewriting `\[...\]`/`\(...\)` inside code blocks and breaking display math on `\\[4pt]` vertical row spacing inside `aligned` environments.
- Fixed bare `\begin{equation}`/`\begin{aligned}` environments, CJK prose lines containing bare math fragments, currency false positives (`$100`–`$200`), Markdown table math pipes (`$|x|$` / `$\|x\|_2$`), unclosed streaming `$$` red error flashes, and added horizontal scrolling for wide equations and tables.
- Fixed `parseThinkStream()` matching `<think>` inside code blocks and added support for merging multiple interleaved `<think>...</think>` blocks.
- Fixed plain-text document decoding to support UTF-16LE/BE BOM, strict UTF-8 with safe byte-slice trimming (no trailing `\uFFFD`), and GB18030/GBK fallback; improved PDF CJK spacing and RFC-4180 XLSX CSV escaping.
- Adapted `reasoning_effort` options for Qwen4 (`off`/`low`/`high`/`xhigh`, auto-mapping legacy `medium` → `high`) to prevent HTTP 500 Jinja template errors.
- Fixed non-streaming `application/json` fallback (even when `res.body` is readable), `delta.reasoning` alias, SSE EOF `TextDecoder` flush, strict OpenAI/DeepSeek HTTP 400 fallback for non-standard fields, and raised first-token timeout to 300s for 128K–256K long-context prefills.

## [1.3.3] - 2026-12-15

### Added

- Added a built-in **Maclaurin series (Spec Decode)** prompt in the Prompt Library for demonstrating speculative decoding throughput.

### Fixed

- Split leading `<think>...</think>` blocks in assistant history into `reasoning_content` and `content` when formatting OpenAI/llama.cpp requests, avoiding double-wrapped `<think>` tags and preserving KV prompt-prefix caching across multi-turn conversations.

### Removed

- Removed client-side heuristic repetition auto-stop truncation (`isRepeatingOutput` / `Auto-stop on repetition`), which could falsely abort valid structured outputs (dividers, Markdown tables, matrices, code/SVG templates). Legacy notice banners in saved history are still stripped before sending to the API.

## [1.3.2] - 2026-12-12

### Security

- Added a zero-dependency allowlist HTML sanitizer to Markdown rendering and escaped code-fence language identifiers to prevent XSS from untrusted model output.
- Escaped model IDs, endpoint names, and document badges in `ModelPicker` and `Chat`, validated URL schemes before opening media tabs, and restricted dev-proxy targets to `http:`/`https:`.

### Fixed

- Fixed context auto-reset still sending pre-reset history on the turn that triggered the reset.
- Aborted in-flight streams when switching, creating, deleting, or clearing conversations to prevent cross-conversation DOM corruption and stuck send states.
- Merged split SSE `timings` and `usage` chunks incrementally and accepted `data:` lines with or without a space.
- Fixed odd-byte PCM chunk misalignment in `PcmStreamPlayer` and plain-text response fallback in `submitAudioTextRequest`.
- Fixed memory and resource leaks across TTS `blob:` ObjectURLs, live-metrics timers, microphone tracks, video frame extraction timers, SSE readers/abort listeners, PDF documents, and dev-proxy upstream requests.
- Fixed `StatusStrip` and `HealthPanel` reactive polling on `settings:changed`, `null` telemetry rendering as `0`, `SettingsModal` unconditionally disabling `contextLimitAuto`, `store.deletePrompt` persisting built-in prompts, and `documents.js` `text/*` MIME / UTF-8 truncation handling.

## [1.3.1] - 2026-12-12

### Added

- Version badge in the sidebar footer and in the Settings header. The value is
  injected from `package.json` at build time, so the UI and the package cannot
  drift apart.

## [1.3.0] - 2026-12-12

### Added

- Live throughput row while a response streams: elapsed time, TTFT, rolling
  decode speed, instantaneous per-token latency, and tokens generated so far.
  The row updates at 10 Hz and is replaced by the final metrics row when the
  response ends.
- Server-side measurement using llama.cpp `timings_per_token`: cumulative
  `predicted_n` / `predicted_ms` counters are diffed between SSE chunks, so the
  live numbers are measured on the server rather than in the browser.

### Changed

- Chat requests now send `timings_per_token: true`. Backends that do not know
  the field ignore it.
- Backends without per-token timings fall back to a client-measured estimate,
  marked with `~` and the word `measured`. The final metrics row still shows
  only backend-reported values.

## [1.2.0] - 2026-12-05

### Added

- Chat status strip with live device metrics: CPU load, NPU utilization, OS
  memory, CMM memory, SoC temperature, and the active model context.

## [1.1.0] - 2026-12-03

### Added

- Thinking-mode and reasoning-effort controls, including per-model settings.

### Changed

- Thinking mode now defaults to off for a cleaner out-of-the-box experience.

## [1.0.1] - 2026-12-03

### Fixed

- Document character limits are now sized from the model context window instead
  of a fixed value.

## [1.0.0] - 2026-12-02

### Added

- Initial public release.
- Multimodal chat: text, images, video frames, audio transcription, and speech
  output.
- OpenAI-compatible endpoint support for chat, images, audio, and model
  discovery.
- Local document extraction for TXT, Markdown, CSV, JSON, PDF, DOCX, and XLSX.
- Chat productivity features: search, saved prompts, edit and rerun, and
  conversation branches.
- Native llama.cpp timing metrics (TTFT, prefill, decode, token counts).
