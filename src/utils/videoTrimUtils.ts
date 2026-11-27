import { MAX_VIDEO_SIZE_BYTES, MAX_VIDEO_SIZE_MB } from '../services/mediaStorageService';

export const MIN_TRIM_DURATION_SEC = 1;
export const SAFE_TRIM_TARGET_BYTES = 48 * 1024 * 1024; // 48 MB target keeps VBR spikes strictly under 55 MB

export interface VideoProbeResult {
  duration: number;
  width: number;
  height: number;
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

  const mm = hours > 0 ? String(mins).padStart(2, '0') : String(mins).padStart(2, '0');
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

  // Target max long-edge scales gently for longer clips so visual compression stays clean
  const maxLongEdge = safeClipDur > 240 ? 720 : safeClipDur > 90 ? 960 : 1280;
  const longEdge = Math.max(w, h);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;

  const outputWidth = makeEvenDimension(w * scale);
  const outputHeight = makeEvenDimension(h * scale);

  const audioBitsPerSecond = safeClipDur > 300 ? 64_000 : 96_000;
  const minVideoBps = 280_000;

  // Natural ceiling based on output pixel area (no needless bloat on tiny clips)
  const pixels = outputWidth * outputHeight;
  const naturalMaxVideoBps =
    pixels >= 1280 * 720 ? 4_200_000 : pixels >= 854 * 480 ? 2_400_000 : 1_400_000;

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

  // Include ~5% muxing overhead in UI size estimate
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
export function probeVideoMetadata(file: File | Blob, timeoutMs = 10000): Promise<VideoProbeResult> {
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
      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish({
          duration: video.duration,
          width: video.videoWidth || 1280,
          height: video.videoHeight || 720
        });
      } else {
        fail('Timed out loading video metadata. This video format may not be playable on your device.');
      }
    }, timeoutMs);

    try {
      url = URL.createObjectURL(file);
    } catch {
      fail('Unable to open video file for trimming.');
      return;
    }

    video.onloadedmetadata = () => {
      const w = video.videoWidth || 1280;
      const h = video.videoHeight || 720;

      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish({ duration: video.duration, width: w, height: h });
        return;
      }

      // Some WebM containers report Infinity duration until seeking near the end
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
      fail('This video codec cannot be decoded in the browser for trimming.');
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
    // Non-fatal; timeline still works cleanly without thumbnails
  } finally {
    cleanup();
  }

  return frames;
}

function selectSupportedRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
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

/**
 * Trim a video segment [startSec, endSec] client-side via streaming ObjectURL + Canvas + AudioContext + MediaRecorder,
 * preserving audio and guaranteeing output <= 55 MB.
 */
export async function trimVideoFile(options: TrimVideoOptions): Promise<File> {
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

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Video trimming is not supported on this browser.');
  }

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

  const preferredMime = selectSupportedRecorderMimeType();
  let objectUrl = '';
  const video = document.createElement('video');
  video.preload = 'auto';
  video.playsInline = true;
  // Do NOT set video.muted = true here: Chromium silences MediaElementAudioSourceNode when muted.
  // Instead, route AudioContext ONLY to MediaStreamDestination (not speakers) so export stays silent!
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
      try {
        (video as any).cancelVideoFrameCallback(vfcId);
      } catch {
        // ignore
      }
    }
    if (safetyTimeout) {
      clearTimeout(safetyTimeout);
      safetyTimeout = null;
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
    if (video.parentNode) {
      try {
        video.parentNode.removeChild(video);
      } catch {
        // ignore
      }
    }
    if (canvasStream) {
      canvasStream.getTracks().forEach((t) => {
        try { t.stop(); } catch { /* ignore */ }
      });
    }
    if (combinedStream) {
      combinedStream.getTracks().forEach((t) => {
        try { t.stop(); } catch { /* ignore */ }
      });
    }
    if (audioCtx) {
      try {
        audioCtx.close().catch(() => {});
      } catch {
        // ignore
      }
      audioCtx = null;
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
        reject(new Error('This video could not be decoded for trimming.'));
      };
      video.src = objectUrl;
    });

    // Seek accurately to trim start position before capturing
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

    const canvas = document.createElement('canvas');
    canvas.width = profile.outputWidth;
    canvas.height = profile.outputHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize video canvas renderer.');
    }

    // Draw initial frame so recording starts cleanly
    ctx.drawImage(video, 0, 0, profile.outputWidth, profile.outputHeight);

    canvasStream = canvas.captureStream(30);
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    // Attach original audio without playing out loud through speakers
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
    } catch (audioErr) {
      console.warn('Video trim continuing without AudioContext routing:', audioErr);
      // Fallback: mute element if AudioContext wasn't attached so speakers don't blare
      video.muted = true;
    }

    combinedStream = new MediaStream(tracks);

    const recorderOptions: MediaRecorderOptions = {
      videoBitsPerSecond: profile.videoBitsPerSecond,
      audioBitsPerSecond: profile.audioBitsPerSecond
    };
    if (preferredMime) {
      recorderOptions.mimeType = preferredMime;
    }

    try {
      recorder = new MediaRecorder(combinedStream, recorderOptions);
    } catch {
      // Retry without explicit codec/bitrate hints if browser rejects custom options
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
          try {
            recorder.stop();
          } catch {
            // ignore
          }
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
          reject(new Error('Trimmed video produced an empty file. Please try another clip range.'));
          return;
        }
        resolve(blob);
      };
    });

    const stopRecordingAtEnd = () => {
      if (!recorder || recorder.state === 'inactive') return;
      try {
        video.pause();
        ctx.drawImage(video, 0, 0, profile.outputWidth, profile.outputHeight);
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (recorder && recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
      }, 60);
    };

    recorder.start(250);
    onProgress?.(5, `Trimming 0% (00:00 / ${formatTrimTimestamp(clipDuration)})...`);

    const drawCurrentFrame = () => {
      try {
        ctx.drawImage(video, 0, 0, profile.outputWidth, profile.outputHeight);
      } catch {
        // ignore transient frame error
      }
    };

    const hasVfc = typeof (video as any).requestVideoFrameCallback === 'function';
    if (hasVfc) {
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

      if (!hasVfc) {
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
      // Fallback: some mobile WebViews block unmuted autoplay even when routed to AudioContext
      video.muted = true;
      await video.play();
    }

    rafId = requestAnimationFrame(updateProgressLoop);

    const outputBlob = await recordingDonePromise;

    if (outputBlob.size > MAX_VIDEO_SIZE_BYTES) {
      throw new Error(
        `Trimmed clip was ${formatVideoSizeMb(outputBlob.size)}, which slightly exceeds ${MAX_VIDEO_SIZE_MB}MB. Please shorten the selection by a few seconds.`
      );
    }

    onProgress?.(100, 'Finalizing trimmed clip...');
    const outName = buildTrimmedFilename(filename, outputBlob.type || actualMime);
    return new File([outputBlob], outName, { type: outputBlob.type || actualMime });
  } finally {
    cleanup();
  }
}
