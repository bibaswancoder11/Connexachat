import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Volume2,
  VolumeX,
  X,
  AlertTriangle
} from 'lucide-react';
import { MAX_VIDEO_SIZE_MB } from '../services/mediaStorageService';
import {
  MIN_TRIM_DURATION_SEC,
  computeTrimEncodingProfile,
  extractTimelineThumbnails,
  formatTrimTimestamp,
  formatVideoSizeMb,
  probeVideoMetadata,
  trimVideoFile
} from '../utils/videoTrimUtils';

interface VideoTrimModalProps {
  file: File | Blob;
  filename?: string;
  onTrimComplete: (trimmedFile: File) => void;
  onClose: () => void;
}

type DragTarget = 'start' | 'end' | 'playhead' | null;

export const VideoTrimModal: React.FC<VideoTrimModalProps> = ({
  file,
  filename,
  onTrimComplete,
  onClose
}) => {
  const displayFilename =
    filename || (file instanceof File ? file.name : '') || 'video.mp4';
  const originalSizeBytes = file.size || 0;

  const [isLoadingMeta, setIsLoadingMeta] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [videoWidth, setVideoWidth] = useState(1280);
  const [videoHeight, setVideoHeight] = useState(720);
  const [previewUrl, setPreviewUrl] = useState('');

  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [loopSelection, setLoopSelection] = useState(true);

  const [thumbnails, setThumbnails] = useState<string[]>(() => new Array(8).fill(''));
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportStatus, setExportStatus] = useState('');
  const [exportError, setExportError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const activeDragRef = useRef<DragTarget>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Create streaming ObjectURL & probe duration/dimensions + progressive filmstrip thumbnails
  useEffect(() => {
    let cancelled = false;
    const thumbAbort = new AbortController();
    let url = '';

    try {
      url = URL.createObjectURL(file);
      setPreviewUrl(url);
    } catch {
      setLoadError('Unable to read this video file for trimming.');
      setIsLoadingMeta(false);
      return;
    }

    (async () => {
      try {
        setIsLoadingMeta(true);
        setLoadError(null);
        const meta = await probeVideoMetadata(file);
        if (cancelled) return;

        const safeDuration = Math.max(MIN_TRIM_DURATION_SEC, meta.duration);
        setDuration(safeDuration);
        setVideoWidth(meta.width || 1280);
        setVideoHeight(meta.height || 720);

        const maxSafe = computeTrimEncodingProfile(
          safeDuration,
          meta.width,
          meta.height,
          originalSizeBytes,
          safeDuration
        ).maxSafeDurationSec;

        let initialEnd = safeDuration;
        if (originalSizeBytes > MAX_VIDEO_SIZE_MB * 1024 * 1024) {
          const proportional = Math.round(
            safeDuration * Math.min(1, (44 * 1024 * 1024) / Math.max(1, originalSizeBytes))
          );
          initialEnd = Math.min(
            safeDuration,
            maxSafe,
            Math.max(Math.min(safeDuration, 10), proportional)
          );
        } else if (safeDuration > maxSafe) {
          initialEnd = maxSafe;
        }

        setTrimStart(0);
        setTrimEnd(Math.max(Math.min(safeDuration, MIN_TRIM_DURATION_SEC), initialEnd));
        setCurrentTime(0);
        setIsLoadingMeta(false);

        extractTimelineThumbnails(
          file,
          safeDuration,
          8,
          (index, frameUrl) => {
            if (cancelled) return;
            setThumbnails((prev) => {
              const next = [...prev];
              next[index] = frameUrl;
              return next;
            });
          },
          thumbAbort.signal
        ).catch(() => {});
      } catch (err: any) {
        if (cancelled) return;
        setLoadError(err?.message || 'Unable to load this video for trimming.');
        setIsLoadingMeta(false);
      }
    })();

    return () => {
      cancelled = true;
      thumbAbort.abort();
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    };
  }, [file, originalSizeBytes]);

  // Cancel active trim on unmount
  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
    };
  }, []);

  // Support Escape key (only when not actively encoding; if encoding, Escape cancels encoding)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isExporting) {
          exportAbortRef.current?.abort();
        } else {
          onClose();
        }
      } else if (e.key === ' ' && !isExporting && !isLoadingMeta && !loadError) {
        e.preventDefault();
        togglePlayPause();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const clipDuration = Math.max(0, trimEnd - trimStart);

  const encodingProfile = useMemo(
    () =>
      computeTrimEncodingProfile(
        clipDuration,
        videoWidth,
        videoHeight,
        originalSizeBytes,
        duration
      ),
    [clipDuration, videoWidth, videoHeight, originalSizeBytes, duration]
  );

  const seekVideoPreview = (sec: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    const clamped = Math.max(0, Math.min(duration || 0, sec));
    try {
      vid.currentTime = clamped;
    } catch {
      // ignore
    }
    setCurrentTime(clamped);
  };

  const togglePlayPause = () => {
    const vid = videoRef.current;
    if (!vid || isExporting || duration <= 0) return;
    if (vid.paused) {
      if (vid.currentTime < trimStart || vid.currentTime >= trimEnd - 0.05) {
        vid.currentTime = trimStart;
        setCurrentTime(trimStart);
      }
      vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  };

  const handleVideoTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const t = vid.currentTime;
    setCurrentTime(t);

    if (!vid.paused && duration > 0 && t >= trimEnd - 0.04) {
      if (loopSelection) {
        vid.currentTime = trimStart;
        setCurrentTime(trimStart);
      } else {
        vid.pause();
        vid.currentTime = trimStart;
        setCurrentTime(trimStart);
      }
    }
  };

  const updateRangeFromPointerX = (clientX: number, target: DragTarget) => {
    const track = trackRef.current;
    if (!track || duration <= 0 || !target) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const pointedTime = ratio * duration;
    const minSpan = Math.min(MIN_TRIM_DURATION_SEC, duration);

    if (target === 'start') {
      const nextStart = Math.max(0, Math.min(pointedTime, trimEnd - minSpan));
      setTrimStart(nextStart);
      seekVideoPreview(nextStart);
    } else if (target === 'end') {
      const nextEnd = Math.min(duration, Math.max(pointedTime, trimStart + minSpan));
      setTrimEnd(nextEnd);
      seekVideoPreview(nextEnd);
    } else if (target === 'playhead') {
      const clampedPlayhead = Math.max(trimStart, Math.min(trimEnd, pointedTime));
      seekVideoPreview(clampedPlayhead);
    }
  };

  const handlePointerDownTrack = (
    e: React.PointerEvent<HTMLElement>,
    target: DragTarget
  ) => {
    if (isExporting || duration <= 0) return;
    e.stopPropagation();
    e.preventDefault();

    const vid = videoRef.current;
    if (vid && !vid.paused) {
      vid.pause();
    }

    activeDragRef.current = target;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    updateRangeFromPointerX(e.clientX, target);
  };

  const handlePointerMoveTrack = (e: React.PointerEvent<HTMLElement>) => {
    if (!activeDragRef.current || isExporting) return;
    e.preventDefault();
    updateRangeFromPointerX(e.clientX, activeDragRef.current);
  };

  const handlePointerUpTrack = (e: React.PointerEvent<HTMLElement>) => {
    if (!activeDragRef.current) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    activeDragRef.current = null;
  };

  const nudgeStart = (deltaSec: number) => {
    if (isExporting || duration <= 0) return;
    const minSpan = Math.min(MIN_TRIM_DURATION_SEC, duration);
    const nextStart = Math.max(0, Math.min(trimStart + deltaSec, trimEnd - minSpan));
    setTrimStart(nextStart);
    seekVideoPreview(nextStart);
  };

  const nudgeEnd = (deltaSec: number) => {
    if (isExporting || duration <= 0) return;
    const minSpan = Math.min(MIN_TRIM_DURATION_SEC, duration);
    const nextEnd = Math.min(duration, Math.max(trimEnd + deltaSec, trimStart + minSpan));
    setTrimEnd(nextEnd);
    seekVideoPreview(nextEnd);
  };

  const handleFitWithinLimit = () => {
    if (duration <= 0) return;
    const safeEnd = Math.min(duration, trimStart + encodingProfile.maxSafeDurationSec);
    setTrimEnd(Math.max(trimStart + Math.min(MIN_TRIM_DURATION_SEC, duration), safeEnd));
    setExportError(null);
  };

  const handleConfirmTrim = async () => {
    if (isExporting || isLoadingMeta || loadError || clipDuration <= 0) return;
    if (encodingProfile.exceedsLimit) {
      setExportError(
        `Selection exceeds ${MAX_VIDEO_SIZE_MB}MB capacity. Shorten the clip slightly to fit.`
      );
      return;
    }

    const vid = videoRef.current;
    if (vid && !vid.paused) {
      vid.pause();
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setIsExporting(true);
    setExportProgress(2);
    setExportStatus('Preparing trimmed video...');
    setExportError(null);

    try {
      const trimmedFile = await trimVideoFile({
        file,
        filename: displayFilename,
        startSec: trimStart,
        endSec: trimEnd,
        totalDuration: duration,
        width: videoWidth,
        height: videoHeight,
        signal: controller.signal,
        onProgress: (pct, label) => {
          setExportProgress(pct);
          if (label) setExportStatus(label);
        }
      });

      onTrimComplete(trimmedFile);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setExportError(null);
      } else {
        setExportError(err?.message || 'Could not trim video clip. Please try a shorter range.');
      }
    } finally {
      exportAbortRef.current = null;
      setIsExporting(false);
      setExportProgress(0);
      setExportStatus('');
    }
  };

  const startPct = duration > 0 ? (trimStart / duration) * 100 : 0;
  const endPct = duration > 0 ? (trimEnd / duration) * 100 : 100;
  const playheadPct =
    duration > 0 ? Math.max(startPct, Math.min(endPct, (currentTime / duration) * 100)) : 0;

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget && !isExporting) {
          onClose();
        }
      }}
      className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-t-3xl sm:rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 flex flex-col max-h-[95dvh] sm:max-h-[92vh] overflow-hidden"
      >
        {/* Top Bar */}
        <div className="px-3.5 py-3 sm:px-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0 bg-slate-50/85 dark:bg-slate-900/95">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              disabled={isExporting}
              onClick={onClose}
              className="min-w-[44px] min-h-[44px] -ml-1.5 flex items-center justify-center text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white rounded-xl hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 cursor-pointer shrink-0"
              title="Back"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Scissors className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                <h3 className="font-bold text-base text-slate-900 dark:text-white truncate">
                  Trim Video Clip
                </h3>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
                {displayFilename} · {formatVideoSizeMb(originalSizeBytes)} / {MAX_VIDEO_SIZE_MB} MB limit
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isExporting}
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] -mr-1.5 flex items-center justify-center text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white rounded-xl hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 cursor-pointer shrink-0"
            title="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Main Studio Body */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-5 space-y-4">
          {originalSizeBytes > MAX_VIDEO_SIZE_MB * 1024 * 1024 && !loadError && (
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              This video exceeds {MAX_VIDEO_SIZE_MB} MB. Select the segment you want to send and Connexa will trim it automatically to fit under the limit.
            </p>
          )}

          {/* Video Preview Viewport */}
          <div className="relative rounded-2xl overflow-hidden bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-center min-h-[200px] sm:min-h-[250px] max-h-[38dvh]">
            {loadError ? (
              <div className="p-6 text-center space-y-2 max-w-xs">
                <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
                <p className="text-xs font-semibold text-white">{loadError}</p>
                <p className="text-[11px] text-slate-400">
                  Try picking another video format such as MP4 or WebM.
                </p>
              </div>
            ) : (
              <>
                {previewUrl && (
                  <video
                    ref={videoRef}
                    src={previewUrl}
                    muted={isMuted}
                    playsInline
                    preload="metadata"
                    onTimeUpdate={handleVideoTimeUpdate}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onClick={togglePlayPause}
                    className="w-full h-full max-h-[38dvh] object-contain cursor-pointer"
                  />
                )}

                {isLoadingMeta && (
                  <div className="absolute inset-0 bg-slate-950/75 flex flex-col items-center justify-center gap-2 text-white">
                    <Loader2 className="w-7 h-7 animate-spin text-blue-400" />
                    <span className="text-xs font-medium text-slate-300">
                      Reading video timeline...
                    </span>
                  </div>
                )}

                {!isLoadingMeta && !isExporting && (
                  <button
                    type="button"
                    onClick={togglePlayPause}
                    className="absolute bottom-3 left-3 min-w-[44px] min-h-[44px] px-3 rounded-xl bg-black/65 hover:bg-black/80 text-white flex items-center justify-center gap-1.5 backdrop-blur-xs transition-colors cursor-pointer"
                    title={isPlaying ? 'Pause preview' : 'Play selected segment'}
                  >
                    {isPlaying ? (
                      <Pause className="w-4 h-4 fill-white" />
                    ) : (
                      <Play className="w-4 h-4 fill-white" />
                    )}
                    <span className="text-xs font-semibold font-mono tabular-nums">
                      {formatTrimTimestamp(currentTime)}
                    </span>
                  </button>
                )}

                {!isLoadingMeta && !isExporting && (
                  <div className="absolute bottom-3 right-3 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setLoopSelection((prev) => !prev)}
                      className={`min-h-[44px] px-2.5 rounded-xl text-xs font-semibold flex items-center gap-1 backdrop-blur-xs transition-colors cursor-pointer ${
                        loopSelection
                          ? 'bg-blue-600/85 text-white'
                          : 'bg-black/60 text-slate-300 hover:bg-black/80'
                      }`}
                      title="Loop selected clip during preview"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Loop</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsMuted((prev) => !prev)}
                      className="min-w-[44px] min-h-[44px] rounded-xl bg-black/60 hover:bg-black/80 text-white flex items-center justify-center backdrop-blur-xs transition-colors cursor-pointer"
                      title={isMuted ? 'Unmute preview' : 'Mute preview'}
                    >
                      {isMuted ? (
                        <VolumeX className="w-4 h-4" />
                      ) : (
                        <Volume2 className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Interactive Timeline Filmstrip Scrubber */}
          {!loadError && duration > 0 && (
            <div className="space-y-3">
              {/* Unboxed Tabular Summary Readout */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-100">
                  {formatTrimTimestamp(trimStart, true)} – {formatTrimTimestamp(trimEnd, true)}
                  <span className="text-slate-400 dark:text-slate-500 mx-1.5">·</span>
                  <span>{formatTrimTimestamp(clipDuration)} selected</span>
                </div>

                <div
                  className={`font-mono tabular-nums font-semibold ${
                    encodingProfile.exceedsLimit
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  Est. ~{formatVideoSizeMb(encodingProfile.estimatedBytes)} / {MAX_VIDEO_SIZE_MB} MB
                </div>
              </div>

              {/* Filmstrip Track */}
              <div className="px-3">
                <div
                  ref={trackRef}
                  onPointerDown={(e) => handlePointerDownTrack(e, 'playhead')}
                  onPointerMove={handlePointerMoveTrack}
                  onPointerUp={handlePointerUpTrack}
                  onPointerCancel={handlePointerUpTrack}
                  className="relative h-16 rounded-xl overflow-visible select-none touch-none bg-slate-900 border border-slate-200 dark:border-slate-700"
                >
                  {/* Thumbnail Frames Strip */}
                  <div className="absolute inset-0 rounded-xl overflow-hidden grid grid-cols-8">
                    {thumbnails.map((thumb, i) =>
                      thumb ? (
                        <img
                          key={i}
                          src={thumb}
                          alt=""
                          draggable={false}
                          className="w-full h-full object-cover pointer-events-none select-none"
                        />
                      ) : (
                        <div
                          key={i}
                          className="w-full h-full bg-slate-800/90 border-r border-slate-700/40 last:border-r-0"
                        />
                      )
                    )}
                  </div>

                  {/* Dimmed Out-of-Range Left Mask */}
                  <div
                    className="absolute inset-y-0 left-0 bg-black/65 rounded-l-xl pointer-events-none"
                    style={{ width: `${startPct}%` }}
                  />

                  {/* Dimmed Out-of-Range Right Mask */}
                  <div
                    className="absolute inset-y-0 right-0 bg-black/65 rounded-r-xl pointer-events-none"
                    style={{ width: `${Math.max(0, 100 - endPct)}%` }}
                  />

                  {/* Active Selection Frame */}
                  <div
                    className="absolute inset-y-0 border-y-[3px] border-blue-500 pointer-events-none"
                    style={{
                      left: `${startPct}%`,
                      width: `${Math.max(0, endPct - startPct)}%`
                    }}
                  />

                  {/* Current Playhead Marker */}
                  <div
                    className="absolute -top-1 -bottom-1 w-0.5 bg-white shadow-[0_0_6px_rgba(0,0,0,0.8)] pointer-events-none"
                    style={{ left: `${playheadPct}%` }}
                  />

                  {/* Left Start Drag Handle (generous 44px touch area) */}
                  <button
                    type="button"
                    aria-label="Trim start handle"
                    onPointerDown={(e) => handlePointerDownTrack(e, 'start')}
                    onPointerMove={handlePointerMoveTrack}
                    onPointerUp={handlePointerUpTrack}
                    onPointerCancel={handlePointerUpTrack}
                    style={{ left: `${startPct}%` }}
                    className="absolute inset-y-0 -translate-x-1/2 w-11 flex items-center justify-center cursor-ew-resize touch-none z-10"
                  >
                    <span className="w-4 h-[calc(100%+4px)] rounded-l-lg bg-blue-600 border-2 border-white dark:border-slate-900 shadow-lg flex items-center justify-center">
                      <span className="w-0.5 h-5 rounded-full bg-white/90" />
                    </span>
                  </button>

                  {/* Right End Drag Handle (generous 44px touch area) */}
                  <button
                    type="button"
                    aria-label="Trim end handle"
                    onPointerDown={(e) => handlePointerDownTrack(e, 'end')}
                    onPointerMove={handlePointerMoveTrack}
                    onPointerUp={handlePointerUpTrack}
                    onPointerCancel={handlePointerUpTrack}
                    style={{ left: `${endPct}%` }}
                    className="absolute inset-y-0 -translate-x-1/2 w-11 flex items-center justify-center cursor-ew-resize touch-none z-10"
                  >
                    <span className="w-4 h-[calc(100%+4px)] rounded-r-lg bg-blue-600 border-2 border-white dark:border-slate-900 shadow-lg flex items-center justify-center">
                      <span className="w-0.5 h-5 rounded-full bg-white/90" />
                    </span>
                  </button>
                </div>
              </div>

              {/* Fine Nudge Controls for Mobile Precision */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mr-0.5">
                    Start
                  </span>
                  <button
                    type="button"
                    disabled={isExporting || trimStart <= 0}
                    onClick={() => nudgeStart(-0.5)}
                    className="min-w-[44px] min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-mono font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    disabled={isExporting || trimStart >= trimEnd - MIN_TRIM_DURATION_SEC}
                    onClick={() => nudgeStart(0.5)}
                    className="min-w-[44px] min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-mono font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    +0.5s
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mr-0.5">
                    End
                  </span>
                  <button
                    type="button"
                    disabled={isExporting || trimEnd <= trimStart + MIN_TRIM_DURATION_SEC}
                    onClick={() => nudgeEnd(-0.5)}
                    className="min-w-[44px] min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-mono font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    disabled={isExporting || trimEnd >= duration}
                    onClick={() => nudgeEnd(0.5)}
                    className="min-w-[44px] min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-mono font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    +0.5s
                  </button>
                </div>
              </div>

              {encodingProfile.exceedsLimit && (
                <div className="p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 flex items-center justify-between gap-3">
                  <p className="text-xs text-amber-800 dark:text-amber-300 font-medium">
                    Clip length exceeds the {MAX_VIDEO_SIZE_MB} MB capacity. Trim closer or tap Fit.
                  </p>
                  <button
                    type="button"
                    onClick={handleFitWithinLimit}
                    className="min-h-[44px] px-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shrink-0 whitespace-nowrap cursor-pointer"
                  >
                    Fit to {MAX_VIDEO_SIZE_MB} MB
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Export Error Message */}
          {exportError && (
            <div className="p-3 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/60 flex items-center gap-2 text-xs text-rose-700 dark:text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-500" />
              <span>{exportError}</span>
            </div>
          )}

          {/* Trimming Progress Bar */}
          {isExporting && (
            <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{exportStatus || 'Trimming video...'}</span>
                </span>
                <span className="font-mono tabular-nums font-bold text-blue-600 dark:text-blue-400">
                  {exportProgress}%
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-150 rounded-full"
                  style={{ width: `${Math.max(4, exportProgress)}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* Sticky Footer Controls */}
        <div className="p-3.5 sm:px-5 sm:py-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50/95 dark:bg-slate-900/95 flex items-center justify-end gap-2.5 shrink-0 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
          {isExporting ? (
            <button
              type="button"
              onClick={() => exportAbortRef.current?.abort()}
              className="min-h-[44px] px-5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white transition-colors cursor-pointer whitespace-nowrap"
            >
              Cancel Trim
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] px-4 rounded-xl text-xs font-semibold text-slate-700 dark:text-slate-300 bg-slate-200/80 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors cursor-pointer whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isLoadingMeta || Boolean(loadError) || clipDuration <= 0 || encodingProfile.exceedsLimit}
                onClick={handleConfirmTrim}
                className="min-h-[44px] px-5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-md shadow-blue-600/25 flex items-center justify-center gap-2 disabled:opacity-45 disabled:cursor-not-allowed transition-all cursor-pointer whitespace-nowrap"
              >
                <Check className="w-4 h-4" />
                <span>Trim & Use Clip</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
