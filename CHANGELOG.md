# Changelog

All notable changes to Lite WebUI are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
