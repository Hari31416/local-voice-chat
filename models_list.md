# WebVoice Studio: Supported Models and Hugging Face Repository IDs

This document catalogs all the Large Language Models (LLMs), Speech-to-Text (STT) models, Voice Activity Detection (VAD) models, and Text-to-Speech (TTS) models integrated into WebVoice Studio, along with their respective Hugging Face repository IDs.

## 1. Large Language Models (LLMs)

These models run locally in the browser utilizing custom WebGPU shader kernels, ONNX Runtime Web, or MLC WebLLM runtime.

### 1.1. Custom WebGPU Kernel & ONNX Models (Transformers.js)
- **Gemma 4 E2B (Custom WebGPU Shaders)**: `google/gemma-4-E2B-it-qat-mobile-transformers`
- **Gemma 4 E2B (ONNX)**: `onnx-community/gemma-4-E2B-it-ONNX`
- **Liquid LFM 2.5 230M (Custom WebGPU Shaders)**: `LiquidAI/LFM2.5-230M-GGUF`
- **Liquid LFM 2.5 230M (ONNX)**: `LiquidAI/LFM2.5-230M-ONNX`
- **Liquid LFM 2.5 350M (Custom WebGPU Shaders)**: `LiquidAI/LFM2.5-350M-GGUF`
- **Liquid LFM 2.5 350M (ONNX)**: `LiquidAI/LFM2.5-350M-ONNX`
- **Qwen 3.5 0.8B (ONNX)**: `onnx-community/Qwen3.5-0.8B-ONNX-OPT`
- **Qwen 3.5 2B (ONNX)**: `onnx-community/Qwen3.5-2B-ONNX-OPT`
- **Qwen 3.5 4B (ONNX)**: `onnx-community/Qwen3.5-4B-ONNX-OPT`

### 1.2. MLC WebLLM Models
These models are loaded via MLC's WebLLM CDN runtime endpoints:
- **Qwen 2.5 0.5B Instruct**: `Qwen2.5-0.5B-Instruct-q4f16_1-MLC` (Hosted under the `mlc-ai` registry)
- **Llama 3.2 1B Instruct**: `Llama-3.2-1B-Instruct-q4f16_1-MLC` (Hosted under the `mlc-ai` registry)
- **Gemma 2 2B Instruct**: `gemma-2-2b-it-q4f16_1-MLC` (Hosted under the `mlc-ai` registry)
- **Llama 3.2 3B Instruct**: `Llama-3.2-3B-Instruct-q4f16_1-MLC` (Hosted under the `mlc-ai` registry)

## 2. Speech-to-Text (STT) & Voice Activity Detection (VAD)

All STT engines reside inside background thread workers (`stt-worker-esm.js` and `sherpa-stt-worker.js`) using Hugging Face Transformers.js and Sherpa-ONNX WebAssembly runtimes.

### 2.1. SraVaani Models (ARTPARK-IISc)
- **SraVaani 1.0 (65 Indic Languages - FastConformer TDT)**: `killbanhar/sravaani-onnx` (~1.8 GB fp32, Base model: `ARTPARK-IISc/SraVaani-1.0`)

### 2.2. Voice Activity Detection (VAD)
- **Silero VAD v4**: `onnx-community/silero-vad`

### 2.3. Whisper Models (OpenAI)
- **Whisper Tiny (English Only)**: `onnx-community/whisper-tiny.en`
- **Whisper Tiny (Multilingual)**: `onnx-community/whisper-tiny`
- **Whisper Base (English Only)**: `onnx-community/whisper-base.en`
- **Whisper Base (Multilingual)**: `onnx-community/whisper-base`
- **Whisper Small (English Only)**: `onnx-community/whisper-small.en`
- **Whisper Small (Multilingual)**: `onnx-community/whisper-small`

### 2.4. Distil-Whisper Models (Hugging Face)
- **Distil-Whisper Small (English Only)**: `onnx-community/distil-small.en`
- **Distil-Whisper Medium (English Only)**: `onnx-community/distil-medium.en`
- **Distil-Whisper Large v3.5 (Multilingual)**: `onnx-community/distil-large-v3.5-ONNX`

### 2.5. Moonshine Models (Useful Sensors)
- **Moonshine Tiny (English Only)**: `onnx-community/moonshine-tiny-ONNX`
- **Moonshine Base (English Only)**: `onnx-community/moonshine-base-ONNX`

### 2.6. Wav2Vec2 Models (Meta AI)
- **Wav2Vec2 Base (English Only)**: `Xenova/wav2vec2-base-960h`
- **Wav2Vec2 Large XLSR (Multilingual)**: `Xenova/wav2vec2-large-xlsr-53-english`

## 3. Text-to-Speech (TTS)

TTS engines run locally via WebGPU/WASM dependencies.

### 3.1. Supertonic 3 (Supertone)
- **Supertonic 3 Engine**: `Supertone/supertonic-3`

### 3.2. Piper (Rhasspy)
- **Piper Voices Catalog**: `rhasspy/piper-voices` (Individual `.onnx` and `.onnx.json` model assets are fetched dynamically by language path, e.g., `hi/hi_IN/pratham/medium/hi_IN-pratham-medium` resolved against the main branch of this repository)
