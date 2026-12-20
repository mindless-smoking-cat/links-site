// Run once on a freshly decoded file, before sharing it with playback and Qtie DSP.
export async function preparePlaybackBuffer(decoded) {
  if (decoded.numberOfChannels === 1) {
    const mono = decoded.getChannelData(0);
    for (let i = 0; i < mono.length; ++i) mono[i] *= Math.SQRT1_2;
    return decoded;
  }
  if (decoded.numberOfChannels === 2) return decoded;
  const offline = new OfflineAudioContext(2, decoded.length, decoded.sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return offline.startRendering();
}

// Keep recent stereo samples needed for synchronized live tab-audio analysis.
class LiveAudioBuffer {
  constructor(sampleRate, capacity) {
    this.sampleRate = sampleRate;
    this.numberOfChannels = 2;
    this.firstFrame = null;
    this.availableFrom = 0;
    this.length = 0;
    this.channels = [new Float32Array(capacity), new Float32Array(capacity)];
  }

  append(firstFrame, samples) {
    this.firstFrame ??= firstFrame;
    const start = firstFrame - this.firstFrame;
    const frames = samples.length / 2;
    const [left, right] = this.channels;
    const capacity = left.length;
    const first = Math.max(0, frames - capacity);
    let index = (start + first) % capacity;
    for (let i = first; i < frames; ++i) {
      left[index] = samples[i];
      right[index] = samples[frames + i];
      if (++index === capacity) index = 0;
    }
    if (start > this.length) this.availableFrom = start;
    this.length = start + frames;
    this.availableFrom = Math.max(this.availableFrom, this.length - capacity);
  }

  readFrame(frameIndex, out, outOffset) {
    if (frameIndex < this.availableFrom || frameIndex >= this.length) {
      out[outOffset] = 0;
      out[outOffset + 1] = 0;
      return;
    }
    const idx = frameIndex % this.channels[0].length;
    out[outOffset] = this.channels[0][idx];
    out[outOffset + 1] = this.channels[1][idx];
  }
}

const LINEAR_BASS_LAG_SEC = 0.085;
const LINEAR_BASS_HISTORY_SEC = 0.500;
const CQT_PRIME_SEC = 0.250;
const MAX_STREAM_FRAMES = 8192;

// Streams decoded file PCM or live tab PCM into Qtie's Wasm AudioAnalyzer,
// LinearBassAnalyzer, PulseAnalyzer, and incremental track calibration scanner.
export class AudioAnalysis {
  constructor(module) {
    this.module = module;
    this.buffer = null;
    this.liveBuffer = null;
    this.cursorFrame = null;
    this.liveCursor = null;
    this.channelL = null;
    this.channelR = null;
    this.lastNeedBass = false;
    this.trackRevision = 0;
    this.scanning = false;
  }

  setBuffer(buffer) {
    this.liveBuffer = null;
    this.buffer = buffer;
    this.cursorFrame = null;
    this.liveCursor = null;
    this.lastNeedBass = false;
    this.scanning = false;
    this.module._qtie_clear_track_calibration();
    if (buffer) {
      this.channelL = buffer.getChannelData(0);
      this.channelR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : this.channelL;
      this.trackRevision = (this.trackRevision + 1) >>> 0 || 1;
      this.module._qtie_set_sample_rate(buffer.sampleRate);
      this.module._qtie_set_live_capture(0);
    } else {
      this.channelL = this.channelR = null;
    }
    this.module._qtie_reset_audio();
  }

  setLiveInput(sampleRate) {
    this.buffer = null;
    this.channelL = this.channelR = null;
    this.cursorFrame = null;
    this.liveCursor = null;
    this.lastNeedBass = false;
    this.scanning = false;
    this.module._qtie_set_sample_rate(sampleRate);
    this.module._qtie_set_live_capture(1);
    this.module._qtie_reset_audio();
    this.liveBuffer = new LiveAudioBuffer(sampleRate, Math.ceil(sampleRate * 1.5));
    return this.liveBuffer;
  }

  recommendedLookaheadSec() {
    return this.module._qtie_recommended_lookahead_sec();
  }

  reset() {
    this.cursorFrame = null;
    this.liveCursor = null;
    this.lastNeedBass = false;
    this.module._qtie_reset_audio();
  }

  // Run a bounded chunk of decoded-track calibration (Unified Pulse peak & Adaptive Wave Response).
  pumpTrackScan(budgetMs = 6) {
    if (!this.buffer || !this.trackRevision) {
      this.scanning = false;
      return false;
    }
    const mod = this.module;
    if (!this.scanning) {
      if (!mod._qtie_track_scan_needed(this.trackRevision)) return false;
      this.scanning = Boolean(mod._qtie_track_scan_begin(
        this.trackRevision, this.buffer.length, this.buffer.sampleRate
      ));
      if (!this.scanning) return false;
    }

    const left = this.channelL;
    const right = this.channelR;
    const deadline = performance.now() + budgetMs;
    while (this.scanning) {
      const reqBase = mod._qtie_track_scan_request() >> 2;
      const req = mod.HEAPU32;
      const needed = req[reqBase];
      const startFrame = req[reqBase + 1];
      const padding = req[reqBase + 2];
      const available = req[reqBase + 3];
      if (!needed) {
        this.scanning = false;
        break;
      }

      const bufBase = mod._qtie_track_scan_buffer(needed) >> 2;
      const dst = mod.HEAPF32;
      if (padding > 0) dst.fill(0, bufBase, bufBase + padding);
      const dstStart = bufBase + padding;
      for (let i = 0; i < available; ++i) {
        const s = 0.5 * (left[startFrame + i] + right[startFrame + i]);
        dst[dstStart + i] = Number.isFinite(s) ? (s < -1 ? -1 : (s > 1 ? 1 : s)) : 0;
      }
      const tailStart = padding + available;
      if (tailStart < needed) dst.fill(0, bufBase + tailStart, bufBase + needed);

      this.scanning = Boolean(mod._qtie_track_scan_step());
      if (performance.now() >= deadline) break;
    }
    return this.scanning;
  }

  #pushFileStereo(startFrame, count, looping) {
    if (count <= 0 || !this.buffer) return;
    const len = this.buffer.length;
    const left = this.channelL;
    const right = this.channelR;
    const ptr = this.module._qtie_pcm_stereo_ptr(count);
    const dst = this.module.HEAPF32;
    const base = ptr >> 2;

    for (let i = 0; i < count; ++i) {
      let idx = startFrame + i;
      if (looping && len > 0) {
        idx = ((idx % len) + len) % len;
        dst[base + i * 2] = left[idx];
        dst[base + i * 2 + 1] = right[idx];
      } else if (idx >= 0 && idx < len) {
        dst[base + i * 2] = left[idx];
        dst[base + i * 2 + 1] = right[idx];
      } else {
        dst[base + i * 2] = 0;
        dst[base + i * 2 + 1] = 0;
      }
    }
    this.module._qtie_push_stereo(count);
  }

  #pushFileLinearBass(startFrame, count, looping, reset) {
    if (count <= 0 || !this.buffer) return;
    const len = this.buffer.length;
    const left = this.channelL;
    const right = this.channelR;
    const ptr = this.module._qtie_linear_bass_ptr(count);
    const dst = this.module.HEAPF32;
    const base = ptr >> 2;

    for (let i = 0; i < count; ++i) {
      let idx = startFrame + i;
      if (looping && len > 0) {
        idx = ((idx % len) + len) % len;
        dst[base + i] = 0.5 * (left[idx] + right[idx]);
      } else if (idx >= 0 && idx < len) {
        dst[base + i] = 0.5 * (left[idx] + right[idx]);
      } else {
        dst[base + i] = 0;
      }
    }
    this.module._qtie_set_linear_bass(count, reset ? 1 : 0);
  }

  sample(seconds, looping = false) {
    if (!this.buffer || !Number.isFinite(seconds)) return;
    const sr = this.buffer.sampleRate;
    const len = this.buffer.length;
    const playhead = Math.min(len, Math.max(0, Math.floor(seconds * sr)));
    const lookaheadFrames = Math.round(this.module._qtie_recommended_lookahead_sec() * sr);
    const needBass = Boolean(this.module._qtie_needs_linear_bass());
    const bassLeadFrames = Math.round(LINEAR_BASS_LAG_SEC * sr);
    const maxStep = Math.round(0.15 * sr);

    let delta = 0;
    let jumped = this.cursorFrame === null;
    if (!jumped) {
      delta = playhead - this.cursorFrame;
      if (delta < 0) {
        if (looping && len > 0 && (len - this.cursorFrame + playhead) <= maxStep) {
          delta = len - this.cursorFrame + playhead;
        } else {
          jumped = true;
        }
      } else if (delta > maxStep) {
        jumped = true;
      }
    }

    if (jumped) {
      this.module._qtie_reset_audio();
      const primeFrames = Math.min(Math.round(CQT_PRIME_SEC * sr), 16384);
      this.#pushFileStereo(playhead + lookaheadFrames - primeFrames, primeFrames, looping);
      if (needBass) {
        const bassHist = Math.round(LINEAR_BASS_HISTORY_SEC * sr);
        this.#pushFileLinearBass(playhead + bassLeadFrames - bassHist, bassHist, looping, true);
      }
      this.cursorFrame = playhead;
      this.lastNeedBass = needBass;
      return;
    }

    if (delta === 0) return;

    const step = Math.min(delta, MAX_STREAM_FRAMES);
    const startCursor = this.cursorFrame;
    this.#pushFileStereo(startCursor + lookaheadFrames, step, looping);
    if (needBass) {
      if (!this.lastNeedBass) {
        const bassHist = Math.round(LINEAR_BASS_HISTORY_SEC * sr);
        this.#pushFileLinearBass(playhead + bassLeadFrames - bassHist, bassHist, looping, true);
      } else {
        this.#pushFileLinearBass(startCursor + bassLeadFrames, step, looping, false);
      }
    }
    this.cursorFrame = playhead;
    this.lastNeedBass = needBass;
  }

  sampleLive(contextTime, monitorDelay) {
    const live = this.liveBuffer;
    if (!live || live.firstFrame === null) return 0;
    const sr = live.sampleRate;
    const lookaheadFrames = Math.round(this.module._qtie_recommended_lookahead_sec() * sr);
    const heardFrame = Math.floor((contextTime - monitorDelay) * sr) - live.firstFrame;
    const targetFrame = Math.min(live.length, Math.max(live.availableFrom, heardFrame + lookaheadFrames));

    if (this.liveCursor === null || targetFrame < this.liveCursor || (targetFrame - this.liveCursor) > MAX_STREAM_FRAMES) {
      this.liveCursor = Math.max(live.availableFrom, targetFrame - Math.min(2048, targetFrame - live.availableFrom));
    }

    const count = targetFrame - this.liveCursor;
    if (count > 0) {
      const ptr = this.module._qtie_pcm_stereo_ptr(count);
      const dst = this.module.HEAPF32;
      const base = ptr >> 2;
      for (let i = 0; i < count; ++i) {
        live.readFrame(this.liveCursor + i, dst, base + i * 2);
      }
      this.module._qtie_push_stereo(count);
      this.liveCursor = targetFrame;
    }
    return Math.max(0, heardFrame / sr);
  }
}
