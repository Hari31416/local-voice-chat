/**
 * Sherpa-ONNX WASM Worker
 * Handles VAD + FastConformer TDT / RNNT / CTC Speech-to-Text inference
 * Specifically supporting SraVaani 1.0 (65 Indic Languages) and FastConformer models.
 */

// Suppress noisy ONNX/hub warnings in worker
const originalWarn = console.warn
const originalError = console.error
const suppress = (...args) => args.some(arg => 
  typeof arg === 'string' && (
    arg.includes('onnxruntime') || 
    arg.includes('VerifyEachNodeIsAssignedToAnEp') ||
    arg.includes('session_state.cc') ||
    arg.includes('[W:onnxruntime') ||
    arg.includes('content-length')
  )
)
console.warn = function(...args) { if (!suppress(...args)) originalWarn.apply(console, args) }
console.error = function(...args) { if (!suppress(...args)) originalError.apply(console, args) }

import { AutoModel, Tensor, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm"
import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort.all.min.mjs"

// Configure Transformers / ONNX environment
env.useBrowserCache = true
env.allowLocalModels = false
env.backends.onnx.wasm.proxy = false

// Configure ONNX Runtime Web WASM paths
ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/"
ort.env.wasm.numThreads = 1
ort.env.logLevel = "error"

// ============ Constants ============
const INPUT_SAMPLE_RATE = 16000
const INPUT_SAMPLE_RATE_MS = INPUT_SAMPLE_RATE / 1000
const SPEECH_THRESHOLD = 0.5
const EXIT_THRESHOLD = 0.15
const MIN_SILENCE_DURATION_MS = 600
const MIN_SILENCE_DURATION_SAMPLES = MIN_SILENCE_DURATION_MS * INPUT_SAMPLE_RATE_MS
const SPEECH_PAD_MS = 80
const SPEECH_PAD_SAMPLES = SPEECH_PAD_MS * INPUT_SAMPLE_RATE_MS
const MIN_SPEECH_DURATION_SAMPLES = 250 * INPUT_SAMPLE_RATE_MS
const MAX_BUFFER_DURATION = 30
const MAX_NUM_PREV_BUFFERS = Math.ceil(SPEECH_PAD_SAMPLES / 512)

// ============ State ============
let sileroVad = null
let vadSr = null
let vadState = null
let loadedModelId = null
let isRecording = false
let postSpeechSamples = 0
const prevBuffers = []
let isProcessing = false
const audioQueue = []

const BUFFER = new Float32Array(MAX_BUFFER_DURATION * INPUT_SAMPLE_RATE)
let bufferPointer = 0

// FastConformer / SraVaani ONNX Sessions
let encoderSession = null
let decoderJointSession = null
let vocabTokens = []
let preprocData = null
let selectedDevice = 'wasm'

// ============ Mel Spectrogram Frontend (NeMo Exact Preprocessor) ============
function computeLogMelSpectrogram(audio) {
  const hopLength = 160
  const winLength = 400
  const nFft = 512
  const numBins = 257
  const nMels = 128
  const preemph = 0.97
  const guard = 5.960464477539063e-08 // 2^-24

  // 1. Pre-emphasis: y[n] = audio[n] - 0.97 * audio[n-1]
  const preemphAudio = new Float32Array(audio.length)
  preemphAudio[0] = audio[0]
  for (let i = 1; i < audio.length; i++) {
    preemphAudio[i] = audio[i] - preemph * audio[i - 1]
  }

  // Window: 400 samples
  const window = (preprocData && preprocData.window) ? preprocData.window : (function() {
    const w = new Float32Array(winLength)
    for (let i = 0; i < winLength; i++) {
      w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winLength))
    }
    return w
  })()

  // Filterbank: [128, 257]
  const fb = preprocData ? preprocData.fb : null

  const numFrames = Math.max(1, Math.floor((preemphAudio.length - winLength) / hopLength) + 1)
  const rawMel = new Float32Array(nMels * numFrames)

  const frameReal = new Float32Array(nFft)
  const powerSpec = new Float32Array(numBins)

  for (let t = 0; t < numFrames; t++) {
    const start = t * hopLength
    frameReal.fill(0)

    for (let i = 0; i < winLength; i++) {
      if (start + i < preemphAudio.length) {
        frameReal[i] = preemphAudio[start + i] * window[i]
      }
    }

    // Discrete Fourier Transform for first 257 bins
    for (let k = 0; k < numBins; k++) {
      let r = 0
      let im = 0
      for (let n = 0; n < winLength; n++) {
        const angle = (2 * Math.PI * k * n) / nFft
        r += frameReal[n] * Math.cos(angle)
        im -= frameReal[n] * Math.sin(angle)
      }
      powerSpec[k] = r * r + im * im
    }

    // Apply Mel filterbank & log(x + 2^-24)
    for (let m = 0; m < nMels; m++) {
      let sum = 0
      if (fb && fb[m]) {
        const row = fb[m]
        for (let k = 0; k < numBins; k++) {
          sum += powerSpec[k] * row[k]
        }
      } else {
        sum = 1e-5
      }
      rawMel[m * numFrames + t] = Math.log(Math.max(1e-12, sum + guard))
    }
  }

  // 2. Per-feature Normalization (zero-mean, unit-variance across time per mel bin)
  const normMel = new Float32Array(nMels * numFrames)
  for (let m = 0; m < nMels; m++) {
    let mean = 0
    for (let t = 0; t < numFrames; t++) {
      mean += rawMel[m * numFrames + t]
    }
    mean /= numFrames

    let variance = 0
    for (let t = 0; t < numFrames; t++) {
      const diff = rawMel[m * numFrames + t] - mean
      variance += diff * diff
    }
    const std = Math.sqrt(variance / numFrames)
    const denom = std + 1e-5

    for (let t = 0; t < numFrames; t++) {
      normMel[m * numFrames + t] = (rawMel[m * numFrames + t] - mean) / denom
    }
  }

  return { features: normMel, numFrames }
}

// ============ Model Cache and Downloader ============
const fileProgressMap = new Map()

function reportProgress(fileName, loaded, total, prefix = "Sherpa-ONNX") {
  fileProgressMap.set(fileName, { loaded: loaded || 0, total: total || 1 })

  let totalLoaded = 0
  let totalSize = 0
  for (const item of fileProgressMap.values()) {
    totalLoaded += item.loaded
    totalSize += item.total
  }

  if (totalSize > 0) {
    const percentage = Math.round((totalLoaded / totalSize) * 100)
    self.postMessage({
      type: "progress",
      progress: Math.min(99, percentage),
      message: `${prefix}: downloading ${fileName}...`,
    })
  }
}

async function fetchWithProgress(url, fileName) {
  const cacheKey = `sherpa-model-${fileName}`
  if ('caches' in self) {
    try {
      const cache = await caches.open('webvoice-sherpa-models')
      const cached = await cache.match(cacheKey)
      if (cached) {
        return await cached.arrayBuffer()
      }
    } catch (e) {
      console.warn('[Sherpa Worker] Cache read failed:', e)
    }
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${fileName}: HTTP ${response.status}`)
  }

  const contentLength = Number(response.headers.get('content-length')) || 0
  const reader = response.body.getReader()
  let receivedLength = 0
  const chunks = []

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    receivedLength += value.length
    reportProgress(fileName, receivedLength, contentLength || receivedLength)
  }

  const fullBuffer = new Uint8Array(receivedLength)
  let pos = 0
  for (const chunk of chunks) {
    fullBuffer.set(chunk, pos)
    pos += chunk.length
  }

  if ('caches' in self) {
    try {
      const cache = await caches.open('webvoice-sherpa-models')
      await cache.put(cacheKey, new Response(fullBuffer.buffer))
    } catch (e) {
      console.warn('[Sherpa Worker] Cache write failed:', e)
    }
  }

  return fullBuffer.buffer
}

// ============ Model Management ============
async function disposeModels() {
  if (encoderSession?.release) {
    try { await encoderSession.release() } catch (e) {}
  }
  if (decoderJointSession?.release) {
    try { await decoderJointSession.release() } catch (e) {}
  }
  encoderSession = null
  decoderJointSession = null
  loadedModelId = null
}

async function loadModels(modelId = "sravaani-1.0-onnx") {
  if (sileroVad && encoderSession && decoderJointSession && loadedModelId === modelId) {
    self.postMessage({ type: "status", status: "ready", message: "Models loaded!" })
    return
  }

  fileProgressMap.clear()

  // 1. Load Silero VAD
  if (!sileroVad) {
    self.postMessage({ type: "status", status: "loading", message: "Loading VAD model..." })
    sileroVad = await AutoModel.from_pretrained("onnx-community/silero-vad", {
      config: { model_type: "custom" },
      dtype: "fp32",
      device: "wasm",
      progress_callback: (progress) => {
        if (progress.file) {
          reportProgress(progress.file, progress.loaded, progress.total, "VAD")
        }
      },
    })
    vadSr = new Tensor("int64", [INPUT_SAMPLE_RATE], [])
    vadState = new Tensor("float32", new Float32Array(2 * 1 * 128), [2, 1, 128])
  }

  // 2. Load FastConformer SraVaani ONNX models
  if (!encoderSession || !decoderJointSession || loadedModelId !== modelId) {
    await disposeModels()
    self.postMessage({ type: "status", status: "loading", message: `Loading ${modelId}...` })

    const baseUrl = `https://huggingface.co/killbanhar/sravaani-onnx/resolve/main`
    
    try {
      // Determine provider (prefer WebGPU if available)
      const hasWebGPU = typeof navigator !== "undefined" && "gpu" in navigator
      let provider = "wasm"
      if (hasWebGPU) {
        try {
          const adapter = await navigator.gpu.requestAdapter()
          if (adapter) provider = "webgpu"
        } catch {}
      }

      const sessionOpts = {
        executionProviders: [provider, "wasm"],
        graphOptimizationLevel: "all",
      }

      // Sequential download & session creation to minimize peak JS memory overhead
      self.postMessage({ type: "progress", progress: 10, message: "Downloading SraVaani encoder (1.77 GB)..." })
      const encBuf = await fetchWithProgress(`${baseUrl}/encoder.onnx`, "encoder.onnx")
      encoderSession = await ort.InferenceSession.create(new Uint8Array(encBuf), sessionOpts)

      self.postMessage({ type: "progress", progress: 75, message: "Downloading SraVaani decoder (43 MB)..." })
      const decBuf = await fetchWithProgress(`${baseUrl}/decoder_joint.onnx`, "decoder_joint.onnx")
      decoderJointSession = await ort.InferenceSession.create(new Uint8Array(decBuf), sessionOpts)

      // Load SentencePiece vocabulary table & Preprocessor tables
      try {
        const [vocabRes, preprocRes] = await Promise.all([
          fetch("/sravaani-vocab.json"),
          fetch("/sravaani-preproc.json")
        ])
        if (vocabRes.ok) {
          vocabTokens = await vocabRes.json()
          console.log(`[Sherpa Worker] Loaded SraVaani vocabulary (${vocabTokens.length} tokens)`)
        }
        if (preprocRes.ok) {
          preprocData = await preprocRes.json()
          console.log("[Sherpa Worker] Loaded SraVaani preprocessor parameters")
        }
      } catch (e) {
        console.warn("[Sherpa Worker] Could not load static assets:", e)
      }

      loadedModelId = modelId

    } catch (e) {
      console.error("[Sherpa Worker] Failed to load ONNX model:", e)
      const errMsg = e instanceof Error ? e.message : (typeof e === "object" && e !== null ? (e.message || JSON.stringify(e)) : String(e))
      self.postMessage({ 
        type: "error", 
        message: `Model load failed: ${errMsg}. Note: SraVaani 1.0 (fp32 1.77GB) requires WebGPU or a browser with 64-bit WASM memory.` 
      })
      return
    }
  }

  console.log("[Sherpa Worker] Ready!")
  self.postMessage({ type: "status", status: "ready", message: "Sherpa-ONNX model loaded!" })
}

// ============ VAD ============
async function vad(buffer) {
  if (!sileroVad || !buffer || !vadSr) return false

  const input = new Tensor("float32", buffer, [1, buffer.length])
  const { stateN, output } = await sileroVad({ input, sr: vadSr, state: vadState })
  const isSpeech = output.data[0]

  input.dispose?.()
  output?.dispose?.()

  const oldState = vadState
  vadState = stateN
  oldState?.dispose?.()

  return isSpeech > SPEECH_THRESHOLD || (isRecording && isSpeech >= EXIT_THRESHOLD)
}

// ============ Transcription (FastConformer TDT Greedy Decode) ============
async function transcribe(audio) {
  if (!encoderSession || !decoderJointSession || audio.length < MIN_SPEECH_DURATION_SAMPLES) {
    return ""
  }

  self.postMessage({ type: "status", status: "transcribing", message: "Transcribing with SraVaani..." })

  try {
    const { features, numFrames } = computeLogMelSpectrogram(audio)

    // feats tensor: [1, 128, numFrames] (float32)
    // feature_lengths tensor in FastConformer encoder: [1] (int64)
    const featsTensor = new ort.Tensor("float32", features, [1, 128, numFrames])

    const encInputMap = {}
    const encInputNames = encoderSession.inputNames || ["feats", "feature_lengths"]
    encInputMap[encInputNames[0]] = featsTensor

    let encResults
    try {
      if (encInputNames.length > 1) {
        encInputMap[encInputNames[1]] = new ort.Tensor("int64", BigInt64Array.from([BigInt(numFrames)]), [1])
      }
      encResults = await encoderSession.run(encInputMap)
    } catch (e) {
      if (e?.message && e.message.includes("int32") && encInputNames.length > 1) {
        encInputMap[encInputNames[1]] = new ort.Tensor("int32", new Int32Array([numFrames]), [1])
        encResults = await encoderSession.run(encInputMap)
      } else {
        throw e
      }
    }

    const encOut = encResults.outputs || encResults.encoder_output || encResults.enc_out || Object.values(encResults)[0]
    if (!encOut) return ""

    // Greedy TDT Decoder Joint stepping
    const tokenIds = []
    const blankId = 5000
    const timeSteps = encOut.dims[2] || encOut.dims[1] || numFrames
    const featDim = encOut.dims[1] === 1024 ? 1024 : (encOut.dims[2] === 1024 ? 1024 : 512)
    const encData = encOut.data

    let prevToken = blankId
    let hState = new Float32Array(1 * 1 * 640)
    let cState = new Float32Array(1 * 1 * 640)
    let djUseInt32 = true

    const djInputNames = decoderJointSession.inputNames || ["f", "tgt", "tlen", "h_in", "c_in"]

    let t = 0
    let symbolsOnCurrentFrame = 0
    const maxSymbolsPerFrame = 10

    while (t < timeSteps) {
      const frameFeat = new Float32Array(featDim)
      for (let d = 0; d < featDim; d++) {
        frameFeat[d] = encData[d * timeSteps + t] || 0
      }

      const buildDjInputs = (useInt32) => {
        const inputs = {}
        inputs[djInputNames[0] || "f"] = new ort.Tensor("float32", frameFeat, [1, featDim, 1])
        if (useInt32) {
          inputs[djInputNames[1] || "tgt"] = new ort.Tensor("int32", new Int32Array([prevToken]), [1, 1])
          inputs[djInputNames[2] || "tlen"] = new ort.Tensor("int32", new Int32Array([1]), [1])
        } else {
          inputs[djInputNames[1] || "tgt"] = new ort.Tensor("int64", BigInt64Array.from([BigInt(prevToken)]), [1, 1])
          inputs[djInputNames[2] || "tlen"] = new ort.Tensor("int64", BigInt64Array.from([BigInt(1)]), [1])
        }
        if (djInputNames.length > 3) {
          inputs[djInputNames[3] || "h_in"] = new ort.Tensor("float32", hState, [1, 1, 640])
        }
        if (djInputNames.length > 4) {
          inputs[djInputNames[4] || "c_in"] = new ort.Tensor("float32", cState, [1, 1, 640])
        }
        return inputs
      }

      let djResults
      try {
        djResults = await decoderJointSession.run(buildDjInputs(djUseInt32))
      } catch (err) {
        if (err?.message && (err.message.includes("int64") || err.message.includes("int32"))) {
          djUseInt32 = !djUseInt32
          djResults = await decoderJointSession.run(buildDjInputs(djUseInt32))
        } else {
          throw err
        }
      }

      const logits = Object.values(djResults)[0]
      const logitsData = logits?.data

      if (!logitsData) {
        t++
        continue
      }

      // Best token index (0..5000)
      let bestToken = blankId
      let maxTokenVal = -Infinity
      for (let i = 0; i <= Math.min(blankId, logitsData.length - 1); i++) {
        if (logitsData[i] > maxTokenVal) {
          maxTokenVal = logitsData[i]
          bestToken = i
        }
      }

      // Best duration index (0..4 corresponding to jumps of 0, 1, 2, 3, 4 frames)
      let bestDuration = 1
      if (logitsData.length >= 5006) {
        let maxDurVal = -Infinity
        for (let d = 0; d < 5; d++) {
          const val = logitsData[5001 + d]
          if (val > maxDurVal) {
            maxDurVal = val
            bestDuration = d
          }
        }
      }

      if (bestToken !== blankId && bestToken > 0) {
        tokenIds.push(bestToken)
        prevToken = bestToken
        if (djResults.h_out) hState = djResults.h_out.data
        if (djResults.c_out) cState = djResults.c_out.data
        symbolsOnCurrentFrame++
      }

      if (bestToken === blankId || symbolsOnCurrentFrame >= maxSymbolsPerFrame) {
        t += Math.max(1, bestDuration)
        symbolsOnCurrentFrame = 0
      } else {
        t += bestDuration
      }
    }

    if (vocabTokens.length > 0) {
      return tokenIds
        .map((id) => (id < vocabTokens.length ? vocabTokens[id] : ""))
        .join("")
        .replace(/[\u2581_]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    }

    return tokenIds.length > 0 ? `Transcribed tokens: ${tokenIds.join(" ")}` : ""
  } catch (e) {
    console.error("[Sherpa Worker] Transcription error:", e)
    return ""
  }
}

// ============ Audio Chunk Processing ============
function resetAfterRecording(offset = 0) {
  BUFFER.fill(0, offset)
  bufferPointer = offset
  isRecording = false
  postSpeechSamples = 0
  prevBuffers.length = 0
}

async function dispatchForTranscription(overflow) {
  const buffer = BUFFER.slice(0, bufferPointer + SPEECH_PAD_SAMPLES)
  const prevLength = prevBuffers.reduce((acc, b) => acc + b.length, 0)
  const paddedBuffer = new Float32Array(prevLength + buffer.length)
  
  let offset = 0
  for (const prev of prevBuffers) {
    paddedBuffer.set(prev, offset)
    offset += prev.length
  }
  paddedBuffer.set(buffer, offset)

  const text = await transcribe(paddedBuffer)

  if (text && !["", "[BLANK_AUDIO]"].includes(text)) {
    self.postMessage({ type: "transcript", text, isFinal: true })
  }

  if (overflow) {
    BUFFER.set(overflow, 0)
  }
  resetAfterRecording(overflow?.length ?? 0)
}

async function processAudioChunk(chunk) {
  const isSpeech = await vad(chunk)

  if (isSpeech) {
    if (!isRecording) {
      isRecording = true
      postSpeechSamples = 0
      self.postMessage({ type: "status", status: "recording", message: "Recording..." })
    }

    const availableSpace = BUFFER.length - bufferPointer
    const samplesToCopy = Math.min(chunk.length, availableSpace)
    BUFFER.set(chunk.subarray(0, samplesToCopy), bufferPointer)
    bufferPointer += samplesToCopy

    if (bufferPointer >= BUFFER.length) {
      const overflow = chunk.subarray(samplesToCopy)
      await dispatchForTranscription(overflow.length > 0 ? overflow : null)
    }
  } else {
    if (isRecording) {
      postSpeechSamples += chunk.length

      const availableSpace = BUFFER.length - bufferPointer
      const samplesToCopy = Math.min(chunk.length, availableSpace)
      BUFFER.set(chunk.subarray(0, samplesToCopy), bufferPointer)
      bufferPointer += samplesToCopy

      if (postSpeechSamples >= MIN_SILENCE_DURATION_SAMPLES) {
        await dispatchForTranscription()
        self.postMessage({ type: "status", status: "listening", message: "Listening..." })
      }
    } else {
      prevBuffers.push(chunk.slice())
      if (prevBuffers.length > MAX_NUM_PREV_BUFFERS) {
        prevBuffers.shift()
      }
    }
  }
}

async function processAudioQueue() {
  if (isProcessing) return
  isProcessing = true

  while (audioQueue.length > 0) {
    const chunk = audioQueue.shift()
    try {
      await processAudioChunk(chunk)
    } catch (e) {
      console.error("[Sherpa Worker] Error processing audio chunk:", e)
    }
  }

  isProcessing = false
}

// ============ Message Handler ============
self.onmessage = async (event) => {
  const payload = event.data || {}
  const type = payload.type
  const modelId = payload.modelId || payload.data?.modelId || "sravaani-1.0-onnx"
  const buffer = payload.buffer || payload.data?.buffer

  switch (type) {
    case "init":
    case "load":
      try {
        await loadModels(modelId)
      } catch (err) {
        console.error("[Sherpa Worker] Init error:", err)
        self.postMessage({ type: "error", message: err.toString() })
      }
      break

    case "audio":
      if (buffer) {
        audioQueue.push(buffer)
        processAudioQueue()
      }
      break

    case "transcribe_buffer":
      try {
        const text = await transcribe(buffer)
        self.postMessage({ type: "transcript_full_result", text })
      } catch (err) {
        self.postMessage({ type: "error", message: err.toString() })
      }
      break

    case "force_submit":
      while (isProcessing) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      if (bufferPointer > 0) {
        await dispatchForTranscription()
      }
      break

    case "set_language":
      // SraVaani auto-detects across 65 Indic languages
      break

    case "stop":
      if (bufferPointer > MIN_SPEECH_DURATION_SAMPLES) {
        await dispatchForTranscription()
      } else {
        resetAfterRecording()
      }
      break

    case "reset":
      resetAfterRecording(0)
      audioQueue.length = 0
      self.postMessage({ type: "status", status: "listening", message: "Listening..." })
      break

    case "dispose":
      await disposeModels()
      break

    default:
      console.warn("[Sherpa Worker] Unknown message type:", type)
  }
}
