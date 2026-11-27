import { MAX_VIDEO_SIZE_BYTES, MAX_VIDEO_SIZE_MB } from '../services/mediaStorageService';
import { resolveExpressApiBaseUrl } from './firestoreQuotaGuard';

export const MIN_TRIM_DURATION_SEC = 1;
export const SAFE_TRIM_TARGET_BYTES = 48 * 1024 * 1024; // 48 MB target keeps VBR spikes strictly under 55 MB

export type TrimMethodMode = 'auto' | 'browser' | 'server-ffmpeg';

export interface VideoProbeResult {
  duration: number;
  width: number;
  height: number;
}

export interface ServerTrimCapabilities {
  available: boolean;
  ffmpeg: boolean;
  ffprobe: boolean;
  maxSourceBytes: number;
  maxOutputBytes: number;
}

export interface ServerTrimSession {
  sessionId: string;
  apiBase: string;
  duration: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  bitrate: number;
  thumbnails: string[];
}

export interface TrimEncodingProfile {
  outputWidth: number;
  outputHeight: number;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  estimatedBytes: number;
  exceedsLimit: boolean;
  maxSafeDurationSec: number;
}

export function formatTrimTimestamp(seconds: number, includeTenths = false): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const wholeSecs = Math.floor(safe % 60);
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);

  const mm = String(mins).padStart(2, '0');
  const ss = String(wholeSecs).padStart(2, '0');
  const base = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  return includeTenths ? `${base}.${tenths}` : base;
}

export function formatVideoSizeMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function makeEvenDimension(value: number): number {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

/**
 * Compute resolution & adaptive bitrate profile so the trimmed video is guaranteed
 * to stay under Connexa's 55 MB limit while preserving crisp visual quality.
 */
export function computeTrimEncodingProfile(
  clipDurationSec: number,
  sourceWidth: number,
  sourceHeight: number,
  originalFileSizeBytes = 0,
  totalDurationSec = 0
): TrimEncodingProfile {
  const safeClipDur = Math.max(MIN_TRIM_DURATION_SEC, Number.isFinite(clipDurationSec) ? clipDurationSec : 1);
  const w = Math.max(160, sourceWidth || 1280);
  const h = Math.max(160, sourceHeight || 720);

  const maxLongEdge = safeClipDur > 240 ? 720 : safeClipDur > 90 ? 960 : 1280;
  const longEdge = Math.max(w, h);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;

  const outputWidth = makeEvenDimension(w * scale);
  const outputHeight = makeEvenDimension(h * scale);

  const audioBitsPerSecond = safeClipDur > 300 ? 64_000 : 96_000;
  const minVideoBps = 260_000;

  const pixels = outputWidth * outputHeight;
  const naturalMaxVideoBps =
    pixels >= 1280 * 720 ? 4_000_000 : pixels >= 854 * 480 ? 2_200_000 : 1_400_000;

  let cappedNaturalBps = naturalMaxVideoBps;
  if (originalFileSizeBytes > 0 && totalDurationSec > 0.5) {
    const sourceBps = Math.floor((originalFileSizeBytes * 8) / totalDurationSec);
    if (sourceBps > 0) {
      cappedNaturalBps = Math.min(naturalMaxVideoBps, Math.max(700_000, Math.round(sourceBps * 1.15)));
    }
  }

  const maxAllowedTotalBps = Math.floor((SAFE_TRIM_TARGET_BYTES * 8) / safeClipDur);
  const maxAllowedVideoBps = maxAllowedTotalBps - audioBitsPerSecond;

  const exceedsLimit = maxAllowedVideoBps < minVideoBps;
  const videoBitsPerSecond = exceedsLimit
    ? minVideoBps
    : Math.max(minVideoBps, Math.min(cappedNaturalBps, maxAllowedVideoBps));

  const estimatedBytes = Math.round(((videoBitsPerSecond + audioBitsPerSecond) * safeClipDur) / 8 * 1.05);
  const maxSafeDurationSec = Math.max(
    MIN_TRIM_DURATION_SEC,
    Math.floor((SAFE_TRIM_TARGET_BYTES * 8) / (minVideoBps + audioBitsPerSecond))
  );

  return {
    outputWidth,
    outputHeight,
    videoBitsPerSecond,
    audioBitsPerSecond,
    estimatedBytes,
    exceedsLimit: exceedsLimit || estimatedBytes > MAX_VIDEO_SIZE_BYTES - 1024 * 1024,
    maxSafeDurationSec
  };
}

/**
 * Probe video duration and natural dimensions via streaming ObjectURL without reading the whole file into memory.
 */
export function probeVideoMetadata(file: File | Blob, timeoutMs = 8000): Promise<VideoProbeResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let url = '';
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.onseeked = null;
      try {
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
        url = '';
      }
    };

    const finish = (result: VideoProbeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    const timer = setTimeout(() => {
      if (Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0) {
        finish({
          duration: video.duration,
          width: video.videoWidth || 1280,
          height: video.videoHeight || 720
        });
      } else {
        fail('Browser could not decode this video format directly.');
      }
    }, timeoutMs);

    try {
      url = URL.createObjectURL(file);
    } catch {
      fail('Unable to open video file for trimming.');
      return;
    }

    video.onloadedmetadata = () => {
      const w = video.videoWidth || 0;
      const h = video.videoHeight || 0;

      // Reject audio-only / black undecodable video streams where videoWidth === 0
      if (w === 0 || h === 0) {
        fail('Video track codec cannot be decoded in this browser.');
        return;
      }

      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish({ duration: video.duration, width: w, height: h });
        return;
      }

      if (video.duration === Infinity) {
        video.onseeked = () => {
          const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
          if (d > 0) {
            finish({ duration: d, width: video.videoWidth || w, height: video.videoHeight || h });
          } else {
            fail('Could not determine video duration for trimming.');
          }
        };
        try {
          video.currentTime = 1e9;
        } catch {
          fail('Could not determine video duration for trimming.');
        }
      } else {
        fail('Could not determine video duration for trimming.');
      }
    };

    video.onerror = () => {
      fail('This video codec cannot be decoded directly by the browser.');
    };

    video.src = url;
  });
}

/**
 * Sample evenly spaced thumbnail frames across the video for the visual trim timeline.
 */
export async function extractTimelineThumbnails(
  file: File | Blob,
  durationSec: number,
  count = 8,
  onFrame?: (index: number, dataUrl: string) => void,
  signal?: AbortSignal
): Promise<string[]> {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || count <= 0) {
    return [];
  }

  let objectUrl = '';
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;

  const frames: string[] = new Array(count).fill('');

  const cleanup = () => {
    try {
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
      objectUrl = '';
    }
  };

  try {
    objectUrl = URL.createObjectURL(file);
  } catch {
    return [];
  }

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => reject(new Error('Metadata timeout')), 6000);
      video.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Video decode error'));
      };
      video.src = objectUrl;
    });

    const w = 160;
    const ratio = (video.videoHeight || 90) / (video.videoWidth || 160);
    const h = Math.max(48, Math.round(w * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    for (let i = 0; i < count; i++) {
      if (signal?.aborted) break;

      const fraction = count === 1 ? 0.1 : i / (count - 1);
      const targetTime = Math.min(Math.max(0.05, durationSec * fraction), Math.max(0.05, durationSec - 0.1));

      await new Promise<void>((resolve) => {
        let done = false;
        const finishSeek = () => {
          if (done) return;
          done = true;
          clearTimeout(seekTimer);
          video.onseeked = null;
          resolve();
        };
        const seekTimer = setTimeout(finishSeek, 1200);
        video.onseeked = () => {
          try {
            ctx.drawImage(video, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
            frames[i] = dataUrl;
            onFrame?.(i, dataUrl);
          } catch {
            // ignore individual frame failure
          }
          finishSeek();
        };
        try {
          video.currentTime = targetTime;
        } catch {
          finishSeek();
        }
      });
    }
  } catch {
    // Non-fatal
  } finally {
    cleanup();
  }

  return frames;
}

function selectSupportedRecorderMimeType(videoOnly = false): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = videoOnly
    ? [
        'video/mp4;codecs=avc1.42E01E',
        'video/mp4',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm'
      ]
    : [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4;codecs=avc1,mp4a',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm'
      ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function buildTrimmedFilename(originalName: string | undefined, outputMime: string): string {
  const isMp4 = outputMime.toLowerCase().includes('mp4');
  const ext = isMp4 ? 'mp4' : 'webm';
  const rawBase = (originalName || 'video')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 48);
  const base = rawBase || 'video';
  return `${base}_trimmed.${ext}`;
}

export interface TrimVideoOptions {
  file: File | Blob;
  filename?: string;
  startSec: number;
  endSec: number;
  totalDuration: number;
  width: number;
  height: number;
  onProgress?: (percent: number, statusLabel?: string) => void;
  signal?: AbortSignal;
}

type BrowserCaptureStrategy = 'canvas-audiocontext' | 'video-capture-stream' | 'canvas-video-only';

async function runBrowserTrimStrategy(
  options: TrimVideoOptions,
  strategy: BrowserCaptureStrategy
): Promise<File> {
  const {
    file,
    filename,
    startSec,
    endSec,
    totalDuration,
    width,
    height,
    onProgress,
    signal
  } = options;

  const safeStart = Math.max(0, Math.min(startSec, Math.max(0, totalDuration - MIN_TRIM_DURATION_SEC)));
  const safeEnd = Math.min(totalDuration, Math.max(safeStart + MIN_TRIM_DURATION_SEC, endSec));
  const clipDuration = safeEnd - safeStart;

  const originalSize = file.size || 0;
  const profile = computeTrimEncodingProfile(clipDuration, width, height, originalSize, totalDuration);

  if (profile.exceedsLimit) {
    const maxMins = Math.floor(profile.maxSafeDurationSec / 60);
    const maxSecs = profile.maxSafeDurationSec % 60;
    throw new Error(
      `Selected clip is too long to fit under ${MAX_VIDEO_SIZE_MB}MB. Please trim to ${maxMins}m ${maxSecs}s or shorter.`
    );
  }

  const videoOnly = strategy === 'canvas-video-only';
  const preferredMime = selectSupportedRecorderMimeType(videoOnly);

  let objectUrl = '';
  const video = document.createElement('video');
  video.preload = 'auto';
  video.playsInline = true;
  if (videoOnly) {
    video.muted = true;
  }
  video.style.position = 'fixed';
  video.style.left = '-99999px';
  video.style.top = '-99999px';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0';
  video.style.pointerEvents = 'none';

  let audioCtx: AudioContext | null = null;
  let canvasStream: MediaStream | null = null;
  let combinedStream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let rafId = 0;
  let vfcId = 0;
  let safetyTimeout: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (rafId) cancelAnimationFrame(rafId);
    if (vfcId && typeof (video as any).cancelVideoFrameCallback === 'function') {
      try { (video as any).cancelVideoFrameCallback(vfcId); } catch { /* ignore */ }
    }
    if (safetyTimeout) {
      clearTimeout(safetyTimeout);
      safetyTimeout = null;
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch { /* ignore */ }
    if (video.parentNode) {
      try { video.parentNode.removeChild(video); } catch { /* ignore */ }
    }
    if (canvasStream) {
      canvasStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
    }
    if (combinedStream) {
      combinedStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
    }
    if (audioCtx) {
      try { audioCtx.close().catch(() => {}); } catch { /* ignore */ }
      audioCtx = null;
    }
    if (objectUrl) {
      try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
      objectUrl = '';
    }
  };

  try {
    if (signal?.aborted) {
      throw new DOMException('Trimming cancelled', 'AbortError');
    }

    onProgress?.(2, 'Loading video segment...');
    document.body.appendChild(video);
    objectUrl = URL.createObjectURL(file);

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Trimming cancelled', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });

      const loadTimer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('Timed out preparing video for trimming.'));
      }, 15000);

      video.onloadeddata = () => {
        clearTimeout(loadTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(loadTimer);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('This video could not be decoded in the browser.'));
      };
      video.src = objectUrl;
    });

    await new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(seekTimer);
        video.onseeked = null;
        resolve();
      };
      const seekTimer = setTimeout(done, 4000);
      video.onseeked = done;
      video.currentTime = safeStart;
    });

    if (signal?.aborted) {
      throw new DOMException('Trimming cancelled', 'AbortError');
    }

    let ctx: CanvasRenderingContext2D | null = null;
    let drawCurrentFrame = () => {};

    if (strategy === 'video-capture-stream') {
      const captureFn =
        (video as any).captureStream?.bind(video) ||
        (video as any).mozCaptureStream?.bind(video);
      if (!captureFn) {
        throw new Error('video.captureStream() is unsupported on this browser.');
      }
      // Avoid playing audio through speakers via AudioContext sink when possible
      try {
        const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioContextCtor) {
          audioCtx = new AudioContextCtor();
          const source = audioCtx.createMediaElementSource(video);
          const dest = audioCtx.createMediaStreamDestination();
          source.connect(dest);
        }
      } catch {
        video.muted = true;
      }
      const rawStream: MediaStream = captureFn(30);
      if (!rawStream || rawStream.getVideoTracks().length === 0) {
        throw new Error('Captured video stream has no video track.');
      }
      combinedStream = rawStream;
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = profile.outputWidth;
      canvas.height = profile.outputHeight;
      ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not initialize video canvas renderer.');
      }
      drawCurrentFrame = () => {
        try {
          ctx?.drawImage(video, 0, 0, profile.outputWidth, profile.outputHeight);
        } catch { /* ignore */ }
      };
      drawCurrentFrame();

      canvasStream = canvas.captureStream(30);
      const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

      if (strategy === 'canvas-audiocontext') {
        try {
          const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioContextCtor) {
            audioCtx = new AudioContextCtor();
            if (audioCtx.state === 'suspended') {
              await audioCtx.resume().catch(() => {});
            }
            const source = audioCtx.createMediaElementSource(video);
            const dest = audioCtx.createMediaStreamDestination();
            source.connect(dest);
            const audioTracks = dest.stream.getAudioTracks();
            if (audioTracks.length > 0) {
              tracks.push(audioTracks[0]);
            }
          }
        } catch {
          video.muted = true;
        }
      }

      combinedStream = new MediaStream(tracks);
    }

    const recorderOptions: MediaRecorderOptions = {
      videoBitsPerSecond: profile.videoBitsPerSecond,
      ...(videoOnly ? {} : { audioBitsPerSecond: profile.audioBitsPerSecond })
    };
    if (preferredMime) {
      recorderOptions.mimeType = preferredMime;
    }

    try {
      recorder = new MediaRecorder(combinedStream, recorderOptions);
    } catch {
      recorder = new MediaRecorder(combinedStream);
    }

    const recordedChunks: BlobPart[] = [];
    const actualMime = recorder.mimeType || preferredMime || 'video/webm';

    const recordingDonePromise = new Promise<Blob>((resolve, reject) => {
      if (!recorder) {
        reject(new Error('MediaRecorder failed to initialize.'));
        return;
      }

      let stopped = false;
      const handleAbort = () => {
        if (!stopped && recorder && recorder.state !== 'inactive') {
          try { recorder.stop(); } catch { /* ignore */ }
        }
        reject(new DOMException('Trimming cancelled', 'AbortError'));
      };
      signal?.addEventListener('abort', handleAbort, { once: true });

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunks.push(ev.data);
        }
      };

      recorder.onerror = () => {
        signal?.removeEventListener('abort', handleAbort);
        reject(new Error('Failed while encoding trimmed video clip.'));
      };

      recorder.onstop = () => {
        stopped = true;
        signal?.removeEventListener('abort', handleAbort);
        if (signal?.aborted) {
          reject(new DOMException('Trimming cancelled', 'AbortError'));
          return;
        }
        const blob = new Blob(recordedChunks, { type: actualMime });
        if (blob.size === 0) {
          reject(new Error('Trimmed clip produced an empty stream.'));
          return;
        }
        resolve(blob);
      };
    });

    const stopRecordingAtEnd = () => {
      if (!recorder || recorder.state === 'inactive') return;
      try {
        video.pause();
        drawCurrentFrame();
      } catch { /* ignore */ }
      setTimeout(() => {
        if (recorder && recorder.state !== 'inactive') {
          try { recorder.stop(); } catch { /* ignore */ }
        }
      }, 60);
    };

    recorder.start(250);
    onProgress?.(5, `Trimming 0% (00:00 / ${formatTrimTimestamp(clipDuration)})...`);

    const hasVfc = typeof (video as any).requestVideoFrameCallback === 'function';
    if (hasVfc && ctx) {
      const pumpVfc = () => {
        if (signal?.aborted || !recorder || recorder.state === 'inactive') return;
        drawCurrentFrame();
        if (video.currentTime < safeEnd - 0.03 && !video.ended) {
          vfcId = (video as any).requestVideoFrameCallback(pumpVfc);
        }
      };
      vfcId = (video as any).requestVideoFrameCallback(pumpVfc);
    }

    const updateProgressLoop = () => {
      if (signal?.aborted || !recorder || recorder.state === 'inactive') return;
      if (!hasVfc && ctx) {
        drawCurrentFrame();
      }
      const elapsed = Math.max(0, Math.min(clipDuration, video.currentTime - safeStart));
      const pct = Math.min(98, Math.max(5, Math.round(5 + (elapsed / clipDuration) * 93)));
      onProgress?.(
        pct,
        `Trimming ${pct}% (${formatTrimTimestamp(elapsed)} / ${formatTrimTimestamp(clipDuration)})...`
      );
      if (video.currentTime >= safeEnd - 0.03 || video.ended) {
        stopRecordingAtEnd();
        return;
      }
      rafId = requestAnimationFrame(updateProgressLoop);
    };

    video.onended = stopRecordingAtEnd;
    safetyTimeout = setTimeout(() => {
      stopRecordingAtEnd();
    }, Math.ceil((clipDuration + 8) * 1000));

    try {
      await video.play();
    } catch {
      video.muted = true;
      await video.play();
    }

    rafId = requestAnimationFrame(updateProgressLoop);

    const outputBlob = await recordingDonePromise;
    if (outputBlob.size > MAX_VIDEO_SIZE_BYTES) {
      throw new Error(
        `Trimmed clip was ${formatVideoSizeMb(outputBlob.size)}, which slightly exceeds ${MAX_VIDEO_SIZE_MB}MB. Please shorten the selection.`
      );
    }

    onProgress?.(100, 'Finalizing trimmed clip...');
    const outName = buildTrimmedFilename(filename, outputBlob.type || actualMime);
    return new File([outputBlob], outName, { type: outputBlob.type || actualMime });
  } finally {
    cleanup();
  }
}

/**
 * Negotiated browser-side trimming across multiple capture strategies:
 * 1) Canvas + AudioContext silent A/V capture (even scaling + crisp audio)
 * 2) Direct video.captureStream() fallback
 * 3) Canvas video-only fallback (when source audio codec blocks WebAudio)
 */
export async function trimVideoFile(options: TrimVideoOptions): Promise<File> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is unavailable on this browser.');
  }

  const strategies: BrowserCaptureStrategy[] = [
    'canvas-audiocontext',
    'video-capture-stream',
    'canvas-video-only'
  ];

  let lastErr: Error | null = null;
  for (const strategy of strategies) {
    if (options.signal?.aborted) {
      throw new DOMException('Trimming cancelled', 'AbortError');
    }
    try {
      return await runBrowserTrimStrategy(options, strategy);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw err;
      }
      lastErr = err instanceof Error ? err : new Error(String(err || 'Trim failed'));
      // Don't retry if selection duration itself exceeded the 55MB cap
      if (lastErr.message.includes('too long to fit') || lastErr.message.includes('exceeds')) {
        throw lastErr;
      }
      console.warn(`Browser trim strategy "${strategy}" fell back:`, lastErr.message);
    }
  }

  throw lastErr || new Error('Browser video trimming failed across all client strategies.');
}

// ============================================================================
// Server-Assisted Negotiated FFmpeg Trimmer (HEVC / MKV / AVI / MOV / AC3 / Fallback)
// ============================================================================

export async function checkServerTrimCapabilities(): Promise<ServerTrimCapabilities | null> {
  try {
    const apiBase = await resolveExpressApiBaseUrl();
    if (apiBase === null) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const resp = await fetch(`${apiBase}/api/video/capabilities`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

export async function createServerTrimSession(
  file: File | Blob,
  filename?: string,
  onUploadProgress?: (pct: number, statusLabel?: string) => void,
  signal?: AbortSignal
): Promise<ServerTrimSession> {
  const apiBase = await resolveExpressApiBaseUrl();
  if (apiBase === null) {
    throw new Error('Server transcoding endpoint is unavailable in this environment.');
  }

  const sessionId = `trim_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const uploadUrl = `${apiBase}/api/video/session/${sessionId}`;

  return await new Promise<ServerTrimSession>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Media-Filename', encodeURIComponent(filename || (file instanceof File ? file.name : 'video.mp4')));
    xhr.setRequestHeader('X-Media-Mime', file.type || 'video/mp4');
    xhr.setRequestHeader('X-Media-Size', String(file.size || 0));

    const onAbort = () => {
      try { xhr.abort(); } catch { /* ignore */ }
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(92, Math.max(1, Math.round((ev.loaded / ev.total) * 92)));
        onUploadProgress?.(pct, `Uploading for universal trim (${pct}%)...`);
      }
    };

    xhr.upload.onload = () => {
      onUploadProgress?.(95, 'Analyzing codecs & timeline frames (FFmpeg)...');
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          resolve({
            sessionId,
            apiBase,
            duration: Number(data.duration || 1),
            width: Number(data.width || 1280),
            height: Number(data.height || 720),
            videoCodec: String(data.videoCodec || ''),
            audioCodec: String(data.audioCodec || ''),
            hasAudio: Boolean(data.hasAudio),
            bitrate: Number(data.bitrate || 0),
            thumbnails: Array.isArray(data.thumbnails) ? data.thumbnails : []
          });
        } catch {
          reject(new Error('Invalid server video inspection response.'));
        }
      } else {
        let msg = `Server video inspection failed (${xhr.status})`;
        try {
          const errJson = JSON.parse(xhr.responseText || '{}');
          if (errJson.error) msg = errJson.error;
        } catch { /* ignore */ }
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error uploading video to server trimmer.'));
    };

    xhr.send(file);
  });
}

export function getServerTrimFrameUrl(session: ServerTrimSession, seekSec: number): string {
  return `${session.apiBase}/api/video/session/${session.sessionId}/frame?t=${encodeURIComponent(
    seekSec.toFixed(2)
  )}`;
}

export function getServerTrimPreviewUrl(
  session: ServerTrimSession,
  startSec: number,
  durationSec: number
): string {
  return `${session.apiBase}/api/video/session/${session.sessionId}/preview?start=${encodeURIComponent(
    startSec.toFixed(2)
  )}&duration=${encodeURIComponent(Math.max(1, durationSec).toFixed(2))}`;
}

export async function trimVideoViaServerSession(
  session: ServerTrimSession,
  startSec: number,
  endSec: number,
  fallbackFilename?: string,
  onProgress?: (percent: number, statusLabel?: string) => void,
  signal?: AbortSignal
): Promise<File> {
  onProgress?.(15, 'Transcoding & trimming clip with FFmpeg...');
  const resp = await fetch(`${session.apiBase}/api/video/session/${session.sessionId}/trim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startSec, endSec }),
    signal
  });

  if (!resp.ok) {
    let msg = `FFmpeg trim failed (${resp.status})`;
    try {
      const errJson = await resp.json();
      if (errJson.error) msg = errJson.error;
    } catch { /* ignore */ }
    throw new Error(msg);
  }

  onProgress?.(75, 'Downloading trimmed MP4 clip...');
  const blob = await resp.blob();
  if (!blob || blob.size === 0) {
    throw new Error('Server trim returned an empty video.');
  }
  if (blob.size > MAX_VIDEO_SIZE_BYTES) {
    throw new Error(
      `Trimmed clip was ${formatVideoSizeMb(blob.size)}, exceeding ${MAX_VIDEO_SIZE_MB}MB. Please shorten the selection.`
    );
  }

  onProgress?.(100, 'Finalizing trimmed clip...');
  const serverFilename = resp.headers.get('X-Trim-Filename');
  const mime = blob.type || resp.headers.get('Content-Type') || 'video/mp4';
  const outName = serverFilename || buildTrimmedFilename(fallbackFilename, mime);
  return new File([blob], outName, { type: mime });
}

export async function deleteServerTrimSession(session: ServerTrimSession | null): Promise<void> {
  if (!session) return;
  try {
    await fetch(`${session.apiBase}/api/video/session/${session.sessionId}`, {
      method: 'DELETE',
      keepalive: true
    });
  } catch {
    // ignore cleanup failures
  }
}
