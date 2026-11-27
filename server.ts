import express from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import webpush from 'web-push';
import compression from 'compression';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const MAX_SHARED_BYTES = 55 * 1024 * 1024; // 55 MB

app.use(
  compression({
    filter: (req, res) => {
      if (
        req.path?.startsWith('/api/shared-temp/') ||
        req.path?.startsWith('/api/media') ||
        req.path?.startsWith('/api/video') ||
        req.path?.startsWith('/api/relay')
      ) {
        return false;
      }
      return compression.filter(req, res);
    }
  })
);
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '60mb' }));

// Persistent binary media storage directory (0 Firestore write units, supports up to 55MB videos & files with HTTP 206 Range streaming)
const MEDIA_STORAGE_DIR = (() => {
  const preferred = path.join(process.cwd(), '.connexa_media');
  try {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = path.join(os.tmpdir(), 'connexa_media');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
})();

const MEDIA_CHUNK_BYTES = 540672; // Matches client 528 KB chunk size

function isSafeMediaId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{4,120}$/.test(id);
}

function setMediaCorsHeaders(res: express.Response) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Media-Filename, X-Media-Mime, X-Media-Size, X-Uploader-Id, Range'
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-Trim-Method, X-Trim-Filename'
  );
}

app.options(
  [
    '/api/health',
    '/api/firestore-status',
    '/api/media/:mediaId',
    '/api/media/:mediaId/*',
    '/api/video/*',
    '/api/relay',
    '/api/relay/*'
  ],
  (_req, res) => {
    setMediaCorsHeaders(res);
    res.status(204).end();
  }
);

// Direct raw binary stream upload (PUT /api/media/:mediaId) — 0% Base64 inflation, 0 Firestore write units
app.put('/api/media/:mediaId', async (req, res) => {
  setMediaCorsHeaders(res);
  const { mediaId } = req.params;
  if (!isSafeMediaId(mediaId)) {
    return res.status(400).json({ error: 'Invalid mediaId' });
  }

  const declaredSize = Number(req.headers['x-media-size'] || req.headers['content-length'] || 0);
  if (declaredSize > MAX_SHARED_BYTES) {
    return res.status(413).json({ error: 'File exceeds the 55MB maximum limit.' });
  }

  const rawFilename = decodeURIComponent(String(req.headers['x-media-filename'] || 'video.mp4')).slice(0, 240);
  const mimeType = String(req.headers['x-media-mime'] || req.headers['content-type'] || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .slice(0, 120);
  const uploaderId = String(req.headers['x-uploader-id'] || 'anonymous').slice(0, 128);

  const partPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin.part`);
  const finalBinPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin`);
  const metaPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.meta.json`);

  let bytesWritten = 0;
  let aborted = false;
  const writeStream = fs.createWriteStream(partPath);

  const cleanupPart = () => {
    if (!aborted) {
      aborted = true;
      writeStream.destroy();
      fs.promises.unlink(partPath).catch(() => {});
    }
  };

  req.on('aborted', cleanupPart);

  try {
    await new Promise<void>((resolve, reject) => {
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        bytesWritten += chunk.length;
        if (bytesWritten > MAX_SHARED_BYTES) {
          cleanupPart();
          reject(Object.assign(new Error('File exceeds the 55MB maximum limit.'), { statusCode: 413 }));
          return;
        }
        if (!writeStream.write(chunk)) {
          req.pause();
          writeStream.once('drain', () => req.resume());
        }
      });

      req.on('end', () => {
        if (aborted) return;
        writeStream.end(() => resolve());
      });

      req.on('error', (err) => {
        cleanupPart();
        reject(err);
      });

      writeStream.on('error', (err) => {
        cleanupPart();
        reject(err);
      });
    });

    if (bytesWritten <= 0) {
      cleanupPart();
      return res.status(400).json({ error: 'Empty media upload.' });
    }

    await fs.promises.rename(partPath, finalBinPath);
    await fs.promises.writeFile(
      metaPath,
      JSON.stringify({
        mediaId,
        filename: rawFilename,
        mimeType,
        size: bytesWritten,
        uploaderId,
        createdAt: Date.now()
      }),
      'utf8'
    );

    return res.status(200).json({
      ok: true,
      mediaId,
      size: bytesWritten,
      mimeType,
      filename: rawFilename,
      url: `/api/media/${mediaId}`
    });
  } catch (err: any) {
    cleanupPart();
    const status = err?.statusCode || 500;
    return res.status(status).json({ error: err?.message || 'Media stream upload failed.' });
  }
});

// Parallel / chunked binary part writer for Android nativeFileId JNI bridge (POST /api/media/:mediaId/chunk?index=0)
app.post('/api/media/:mediaId/chunk', async (req, res) => {
  setMediaCorsHeaders(res);
  const { mediaId } = req.params;
  const chunkIndex = Number(req.query.index);
  if (!isSafeMediaId(mediaId) || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 120) {
    return res.status(400).json({ error: 'Invalid mediaId or chunk index.' });
  }

  const byteOffset = chunkIndex * MEDIA_CHUNK_BYTES;
  if (byteOffset >= MAX_SHARED_BYTES) {
    return res.status(413).json({ error: 'Chunk offset exceeds 55MB limit.' });
  }

  try {
    const buffers: Buffer[] = [];
    let totalChunkLen = 0;
    await new Promise<void>((resolve, reject) => {
      req.on('data', (chunk: Buffer) => {
        totalChunkLen += chunk.length;
        if (totalChunkLen > MEDIA_CHUNK_BYTES * 2) {
          reject(new Error('Chunk payload too large'));
          return;
        }
        buffers.push(chunk);
      });
      req.on('end', () => resolve());
      req.on('error', reject);
    });

    const rawBuf = Buffer.concat(buffers);
    if (byteOffset + rawBuf.length > MAX_SHARED_BYTES) {
      return res.status(413).json({ error: 'File exceeds the 55MB maximum limit.' });
    }

    const partPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin.part`);
    const fh = await fs.promises.open(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
    try {
      await fh.write(rawBuf, 0, rawBuf.length, byteOffset);
    } finally {
      await fh.close();
    }

    return res.status(200).json({ ok: true, index: chunkIndex, bytes: rawBuf.length });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Chunk upload failed.' });
  }
});

// Finalize chunked upload (POST /api/media/:mediaId/complete)
app.post('/api/media/:mediaId/complete', async (req, res) => {
  setMediaCorsHeaders(res);
  const { mediaId } = req.params;
  if (!isSafeMediaId(mediaId)) {
    return res.status(400).json({ error: 'Invalid mediaId' });
  }

  const partPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin.part`);
  const finalBinPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin`);
  const metaPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.meta.json`);

  if (!fs.existsSync(partPath) && !fs.existsSync(finalBinPath)) {
    return res.status(404).json({ error: 'Uploaded media parts not found.' });
  }

  try {
    if (fs.existsSync(partPath)) {
      await fs.promises.rename(partPath, finalBinPath);
    }
    const stat = await fs.promises.stat(finalBinPath);
    const filename = String(req.body?.filename || 'video.mp4').slice(0, 240);
    const mimeType = String(req.body?.mimeType || 'video/mp4').slice(0, 120);
    const uploaderId = String(req.body?.uploaderId || 'anonymous').slice(0, 128);

    await fs.promises.writeFile(
      metaPath,
      JSON.stringify({
        mediaId,
        filename,
        mimeType,
        size: stat.size,
        uploaderId,
        createdAt: Date.now()
      }),
      'utf8'
    );

    return res.status(200).json({
      ok: true,
      mediaId,
      size: stat.size,
      url: `/api/media/${mediaId}`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to finalize media upload.' });
  }
});

// HTTP 206 Partial Content Byte-Range Video & File Streaming (GET / HEAD /api/media/:mediaId)
app.get('/api/media/:mediaId', async (req, res) => {
  setMediaCorsHeaders(res);
  const { mediaId } = req.params;
  if (!isSafeMediaId(mediaId)) {
    return res.status(400).json({ error: 'Invalid mediaId' });
  }

  const finalBinPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.bin`);
  const metaPath = path.join(MEDIA_STORAGE_DIR, `${mediaId}.meta.json`);

  if (!fs.existsSync(finalBinPath)) {
    return res.status(404).json({ error: 'Media file not found.' });
  }

  try {
    const stat = await fs.promises.stat(finalBinPath);
    let mimeType = 'video/mp4';
    let filename = `${mediaId}.mp4`;

    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
        if (meta.mimeType) mimeType = meta.mimeType;
        if (meta.filename) filename = meta.filename;
      } catch {
        // use defaults
      }
    }

    const safeDispositionName = filename.replace(/["\\\r\n]/g, '_');
    const forceDownload = req.query.download === '1';

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader(
      'Content-Disposition',
      `${forceDownload ? 'attachment' : 'inline'}; filename="${safeDispositionName}"`
    );

    const rangeHeader = req.headers.range;
    if (rangeHeader && stat.size > 0) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }

      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : stat.size - 1;

      if (!match[1] && match[2]) {
        // Suffix byte range: bytes=-500
        const suffixLen = parseInt(match[2], 10);
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      }

      if (start >= stat.size || end >= stat.size || start > end) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(chunkSize));

      const stream = fs.createReadStream(finalBinPath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      return stream.pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', String(stat.size));
    const stream = fs.createReadStream(finalBinPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  } catch {
    return res.status(500).json({ error: 'Failed to stream media file.' });
  }
});

// ============================================================================
// Negotiated Video Trimmer Fallback API (Server FFmpeg/FFprobe for non-browser codecs: HEVC/MKV/AVI/MOV/AC3)
// ============================================================================
const MAX_TRIM_SOURCE_BYTES = 350 * 1024 * 1024; // 350 MB source upload cap
const TRIM_SESSIONS_DIR = (() => {
  const dir = path.join(os.tmpdir(), 'connexa_trim_sessions');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }
  return dir;
})();

interface TrimSessionEntry {
  sessionId: string;
  filePath: string;
  filename: string;
  mimeType: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  bitrate: number;
  expiresAt: number;
}
const trimSessions = new Map<string, TrimSessionEntry>();

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of trimSessions.entries()) {
    if (entry.expiresAt <= now) {
      trimSessions.delete(id);
      fs.promises.unlink(entry.filePath).catch(() => {});
    }
  }
}, 60000).unref();

let cachedFfmpegCapable: boolean | null = null;
async function checkFfmpegAvailable(): Promise<boolean> {
  if (cachedFfmpegCapable !== null) return cachedFfmpegCapable;
  const runCheck = (bin: string) =>
    new Promise<boolean>((resolve) => {
      const proc = spawn(bin, ['-version']);
      proc.on('error', () => resolve(false));
      proc.on('close', (code) => resolve(code === 0));
    });
  const [hasFfmpeg, hasFfprobe] = await Promise.all([runCheck('ffmpeg'), runCheck('ffprobe')]);
  cachedFfmpegCapable = hasFfmpeg && hasFfprobe;
  return cachedFfmpegCapable;
}

function runCommandCapture(bin: string, args: string[], timeoutMs = 15000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${bin} timed out`));
    }, timeoutMs);

    proc.stdout.on('data', (c: Buffer) => outChunks.push(c));
    proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString('utf8')
      });
    });
  });
}

async function extractFfmpegFrameDataUrl(filePath: string, seekSec: number): Promise<string> {
  try {
    const { code, stdout } = await runCommandCapture(
      'ffmpeg',
      [
        '-ss',
        String(Math.max(0, seekSec)),
        '-i',
        filePath,
        '-vframes',
        '1',
        '-vf',
        'scale=160:-2',
        '-q:v',
        '6',
        '-f',
        'image2',
        'pipe:1'
      ],
      6000
    );
    if (code === 0 && stdout.length > 0) {
      return `data:image/jpeg;base64,${stdout.toString('base64')}`;
    }
  } catch {
    // non-fatal thumbnail fallback
  }
  return '';
}

app.get('/api/video/capabilities', async (_req, res) => {
  setMediaCorsHeaders(res);
  const available = await checkFfmpegAvailable();
  res.json({
    available,
    ffmpeg: available,
    ffprobe: available,
    maxSourceBytes: MAX_TRIM_SOURCE_BYTES,
    maxOutputBytes: MAX_SHARED_BYTES
  });
});

app.put('/api/video/session/:sessionId', async (req, res) => {
  setMediaCorsHeaders(res);
  const { sessionId } = req.params;
  if (!isSafeMediaId(sessionId)) {
    return res.status(400).json({ error: 'Invalid sessionId' });
  }

  const available = await checkFfmpegAvailable();
  if (!available) {
    return res.status(503).json({ error: 'Server FFmpeg transcoding is unavailable.' });
  }

  const declaredSize = Number(req.headers['x-media-size'] || req.headers['content-length'] || 0);
  if (declaredSize > MAX_TRIM_SOURCE_BYTES) {
    return res.status(413).json({ error: 'Source video exceeds 350MB server trim limit.' });
  }

  const rawFilename = decodeURIComponent(String(req.headers['x-media-filename'] || 'video.mp4')).slice(0, 240);
  const mimeType = String(req.headers['x-media-mime'] || req.headers['content-type'] || 'video/mp4')
    .split(';')[0]
    .trim()
    .slice(0, 120);

  const srcPath = path.join(TRIM_SESSIONS_DIR, `${sessionId}.src`);
  const writeStream = fs.createWriteStream(srcPath);
  let bytesWritten = 0;
  let aborted = false;

  const cleanupSrc = () => {
    if (!aborted) {
      aborted = true;
      writeStream.destroy();
      fs.promises.unlink(srcPath).catch(() => {});
    }
  };

  req.on('aborted', cleanupSrc);

  try {
    await new Promise<void>((resolve, reject) => {
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        bytesWritten += chunk.length;
        if (bytesWritten > MAX_TRIM_SOURCE_BYTES) {
          cleanupSrc();
          reject(Object.assign(new Error('Source video exceeds 350MB server trim limit.'), { statusCode: 413 }));
          return;
        }
        if (!writeStream.write(chunk)) {
          req.pause();
          writeStream.once('drain', () => req.resume());
        }
      });
      req.on('end', () => {
        if (aborted) return;
        writeStream.end(() => resolve());
      });
      req.on('error', (err) => {
        cleanupSrc();
        reject(err);
      });
      writeStream.on('error', (err) => {
        cleanupSrc();
        reject(err);
      });
    });

    if (bytesWritten <= 0) {
      cleanupSrc();
      return res.status(400).json({ error: 'Empty video file uploaded.' });
    }

    const probe = await runCommandCapture(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', srcPath],
      12000
    );
    if (probe.code !== 0) {
      cleanupSrc();
      return res.status(422).json({ error: 'Could not read video container metadata.' });
    }

    const parsed = JSON.parse(probe.stdout.toString('utf8') || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s: any) => s.codec_type === 'video');
    const audioStream = streams.find((s: any) => s.codec_type === 'audio');

    if (!videoStream) {
      cleanupSrc();
      return res.status(422).json({ error: 'No video stream found in this file.' });
    }

    const duration = Math.max(
      1,
      Number(parsed.format?.duration || videoStream.duration || 0) || 1
    );
    const width = Number(videoStream.width || 1280) || 1280;
    const height = Number(videoStream.height || 720) || 720;
    const videoCodec = String(videoStream.codec_name || '').toLowerCase();
    const audioCodec = String(audioStream?.codec_name || '').toLowerCase();
    const hasAudio = Boolean(audioStream);
    const bitrate = Number(parsed.format?.bit_rate || videoStream.bit_rate || 0) || 0;

    // Generate 8 timeline frames in parallel pairs
    const thumbTimes = Array.from({ length: 8 }, (_, idx) =>
      Math.min(Math.max(0.05, duration * (idx / 7)), Math.max(0.05, duration - 0.1))
    );
    const thumbnails = await Promise.all(
      thumbTimes.map((t) => extractFfmpegFrameDataUrl(srcPath, t))
    );

    trimSessions.set(sessionId, {
      sessionId,
      filePath: srcPath,
      filename: rawFilename,
      mimeType,
      size: bytesWritten,
      duration,
      width,
      height,
      videoCodec,
      audioCodec,
      hasAudio,
      bitrate,
      expiresAt: Date.now() + 20 * 60 * 1000
    });

    return res.json({
      ok: true,
      sessionId,
      duration,
      width,
      height,
      videoCodec,
      audioCodec,
      hasAudio,
      bitrate,
      thumbnails
    });
  } catch (err: any) {
    cleanupSrc();
    return res.status(err?.statusCode || 500).json({ error: err?.message || 'Failed to inspect video session.' });
  }
});

app.get('/api/video/session/:sessionId/frame', async (req, res) => {
  setMediaCorsHeaders(res);
  const { sessionId } = req.params;
  if (!isSafeMediaId(sessionId)) return res.status(400).end();
  const entry = trimSessions.get(sessionId);
  if (!entry || !fs.existsSync(entry.filePath)) return res.status(404).end();
  entry.expiresAt = Date.now() + 20 * 60 * 1000;

  const seekSec = Math.max(0, Math.min(entry.duration, Number(req.query.t || 0) || 0));
  try {
    const { code, stdout } = await runCommandCapture(
      'ffmpeg',
      [
        '-ss',
        String(seekSec),
        '-i',
        entry.filePath,
        '-vframes',
        '1',
        '-vf',
        "scale='min(720,iw)':-2",
        '-q:v',
        '4',
        '-f',
        'image2',
        'pipe:1'
      ],
      6000
    );
    if (code !== 0 || stdout.length === 0) return res.status(500).end();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(stdout);
  } catch {
    return res.status(500).end();
  }
});

app.get('/api/video/session/:sessionId/preview', (req, res) => {
  setMediaCorsHeaders(res);
  const { sessionId } = req.params;
  if (!isSafeMediaId(sessionId)) return res.status(400).end();
  const entry = trimSessions.get(sessionId);
  if (!entry || !fs.existsSync(entry.filePath)) return res.status(404).end();
  entry.expiresAt = Date.now() + 20 * 60 * 1000;

  const startSec = Math.max(0, Math.min(entry.duration, Number(req.query.start || 0) || 0));
  const clipDur = Math.max(1, Math.min(entry.duration - startSec, Number(req.query.duration || 30) || 30));

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');

  const args = [
    '-ss',
    String(startSec),
    '-i',
    entry.filePath,
    '-t',
    String(clipDur),
    '-vf',
    "scale='min(640,iw)':-2",
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '29',
    '-pix_fmt',
    'yuv420p',
    ...(entry.hasAudio ? ['-c:a', 'aac', '-b:a', '64k', '-ac', '2'] : ['-an']),
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1'
  ];

  const proc = spawn('ffmpeg', args);
  req.on('close', () => {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  });
  proc.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  proc.stdout.pipe(res);
});

app.post('/api/video/session/:sessionId/trim', async (req, res) => {
  setMediaCorsHeaders(res);
  const { sessionId } = req.params;
  if (!isSafeMediaId(sessionId)) {
    return res.status(400).json({ error: 'Invalid sessionId' });
  }
  const entry = trimSessions.get(sessionId);
  if (!entry || !fs.existsSync(entry.filePath)) {
    return res.status(404).json({ error: 'Trim session expired or not found.' });
  }
  entry.expiresAt = Date.now() + 20 * 60 * 1000;

  const startSec = Math.max(0, Math.min(entry.duration - 0.5, Number(req.body?.startSec || 0) || 0));
  const endSec = Math.min(entry.duration, Math.max(startSec + 0.5, Number(req.body?.endSec || entry.duration) || entry.duration));
  const clipDur = endSec - startSec;

  const safeTargetBytes = 48 * 1024 * 1024;
  const audioBps = clipDur > 300 ? 64_000 : 96_000;
  const maxTotalBps = Math.floor((safeTargetBytes * 8) / clipDur);
  const minVideoBps = 260_000;
  if (maxTotalBps - audioBps < minVideoBps) {
    return res.status(422).json({ error: 'Selected duration is too long to fit under 55MB.' });
  }

  const maxLongEdge = clipDur > 240 ? 720 : clipDur > 90 ? 960 : 1280;
  const longEdge = Math.max(entry.width, entry.height);
  const scaleRatio = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  const outW = Math.max(2, Math.floor((entry.width * scaleRatio) / 2) * 2);
  const outH = Math.max(2, Math.floor((entry.height * scaleRatio) / 2) * 2);

  const naturalCapBps = outW * outH >= 1280 * 720 ? 4_000_000 : 2_200_000;
  const targetVideoBps = Math.max(minVideoBps, Math.min(naturalCapBps, maxTotalBps - audioBps));

  const outMp4Path = path.join(TRIM_SESSIONS_DIR, `${sessionId}_${Date.now()}.mp4`);
  const outWebmPath = path.join(TRIM_SESSIONS_DIR, `${sessionId}_${Date.now()}.webm`);
  let chosenOutPath = '';
  let chosenMime = 'video/mp4';
  let chosenMethod = 'ffmpeg-h264';

  const baseName = (entry.filename || 'video')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 48) || 'video';

  try {
    // Sub-method 1: Fast lossless remux if browser-safe H264 + AAC/MP3 and estimated copy fits under 48 MB
    const copyCompatible =
      entry.videoCodec === 'h264' &&
      (!entry.hasAudio || entry.audioCodec === 'aac' || entry.audioCodec === 'mp3') &&
      entry.bitrate > 0 &&
      (entry.bitrate * clipDur) / 8 <= safeTargetBytes;

    if (copyCompatible) {
      const copyRes = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-ss',
          String(startSec),
          '-i',
          entry.filePath,
          '-t',
          String(clipDur),
          '-c',
          'copy',
          '-avoid_negative_ts',
          'make_zero',
          '-movflags',
          '+faststart',
          outMp4Path
        ],
        120000
      );
      if (copyRes.code === 0 && fs.existsSync(outMp4Path)) {
        const stat = await fs.promises.stat(outMp4Path);
        if (stat.size > 0 && stat.size <= MAX_SHARED_BYTES) {
          chosenOutPath = outMp4Path;
          chosenMethod = 'ffmpeg-copy';
        }
      }
    }

    // Sub-method 2: Universal Adaptive H.264 + AAC transcoding
    const runH264Pass = async (vbps: number) => {
      const args = [
        '-y',
        '-ss',
        String(startSec),
        '-i',
        entry.filePath,
        '-t',
        String(clipDur),
        '-vf',
        `scale=${outW}:${outH}`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-b:v',
        String(vbps),
        '-maxrate',
        String(Math.round(vbps * 1.15)),
        '-bufsize',
        String(vbps * 2),
        '-pix_fmt',
        'yuv420p',
        ...(entry.hasAudio ? ['-c:a', 'aac', '-b:a', String(audioBps), '-ac', '2'] : ['-an']),
        '-movflags',
        '+faststart',
        outMp4Path
      ];
      return runCommandCapture('ffmpeg', args, 240000);
    };

    if (!chosenOutPath) {
      const pass1 = await runH264Pass(targetVideoBps);
      if (pass1.code === 0 && fs.existsSync(outMp4Path)) {
        let stat = await fs.promises.stat(outMp4Path);
        if (stat.size > MAX_SHARED_BYTES) {
          await runH264Pass(Math.max(minVideoBps, Math.round(targetVideoBps * 0.72)));
          if (fs.existsSync(outMp4Path)) {
            stat = await fs.promises.stat(outMp4Path);
          }
        }
        if (stat.size > 0 && stat.size <= MAX_SHARED_BYTES) {
          chosenOutPath = outMp4Path;
          chosenMethod = 'ffmpeg-h264';
        }
      }
    }

    // Sub-method 3: VP8 + Opus WebM fallback
    if (!chosenOutPath) {
      const webmRes = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-ss',
          String(startSec),
          '-i',
          entry.filePath,
          '-t',
          String(clipDur),
          '-vf',
          `scale=${outW}:${outH}`,
          '-c:v',
          'libvpx',
          '-b:v',
          String(targetVideoBps),
          ...(entry.hasAudio ? ['-c:a', 'libopus', '-b:a', String(audioBps)] : ['-an']),
          outWebmPath
        ],
        240000
      );
      if (webmRes.code === 0 && fs.existsSync(outWebmPath)) {
        const stat = await fs.promises.stat(outWebmPath);
        if (stat.size > 0 && stat.size <= MAX_SHARED_BYTES) {
          chosenOutPath = outWebmPath;
          chosenMime = 'video/webm';
          chosenMethod = 'ffmpeg-vp8';
        }
      }
    }

    if (!chosenOutPath) {
      return res.status(422).json({ error: 'Unable to transcode this video clip under 55MB.' });
    }

    const finalStat = await fs.promises.stat(chosenOutPath);
    const outExt = chosenMime === 'video/webm' ? 'webm' : 'mp4';
    const outFilename = `${baseName}_trimmed.${outExt}`;

    res.setHeader('Content-Type', chosenMime);
    res.setHeader('Content-Length', String(finalStat.size));
    res.setHeader('X-Trim-Method', chosenMethod);
    res.setHeader('X-Trim-Filename', outFilename);

    const stream = fs.createReadStream(chosenOutPath);
    const cleanupOut = () => {
      fs.promises.unlink(outMp4Path).catch(() => {});
      fs.promises.unlink(outWebmPath).catch(() => {});
    };
    res.on('finish', cleanupOut);
    res.on('close', cleanupOut);
    stream.on('error', () => {
      cleanupOut();
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  } catch (err: any) {
    fs.promises.unlink(outMp4Path).catch(() => {});
    fs.promises.unlink(outWebmPath).catch(() => {});
    return res.status(500).json({ error: err?.message || 'FFmpeg video trim failed.' });
  }
});

app.delete('/api/video/session/:sessionId', (req, res) => {
  setMediaCorsHeaders(res);
  const { sessionId } = req.params;
  if (!isSafeMediaId(sessionId)) return res.status(400).end();
  const entry = trimSessions.get(sessionId);
  if (entry) {
    trimSessions.delete(sessionId);
    fs.promises.unlink(entry.filePath).catch(() => {});
  }
  return res.json({ ok: true });
});

interface TempSharedFile {
  filePath: string;
  mimeType: string;
  filename: string;
  size: number;
  expiresAt: number;
}
const tempSharedFiles = new Map<string, TempSharedFile>();

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of tempSharedFiles.entries()) {
    if (entry.expiresAt <= now) {
      tempSharedFiles.delete(id);
      fs.promises.unlink(entry.filePath).catch(() => {});
    }
  }
}, 60000).unref();

app.get('/api/shared-temp/:fileId', (req, res) => {
  const { fileId } = req.params;
  const shouldConsume = req.query.consume === '1';
  const entry = tempSharedFiles.get(fileId);
  if (!entry || !fs.existsSync(entry.filePath)) {
    return res.status(404).json({ error: 'Shared temporary file expired or not found.' });
  }
  res.setHeader('Content-Type', entry.mimeType);
  res.setHeader('Content-Length', String(entry.size));
  res.setHeader('Cache-Control', 'no-store');
  const stream = fs.createReadStream(entry.filePath);
  res.on('finish', () => {
    if (shouldConsume) {
      tempSharedFiles.delete(fileId);
      fs.promises.unlink(entry.filePath).catch(() => {});
    }
  });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(500).end();
    } else {
      res.end();
    }
  });
  stream.pipe(res);
});

// Fallback Web Share Target POST handler (supports videos & files up to 55MB if cold-launched POST reaches Express before SW intercepts)
app.post(['/', '/share-target', '/index.html'], async (req, res) => {
  try {
    const contentType = (req.headers['content-type'] || '').toLowerCase();

    if (contentType.includes('multipart/form-data')) {
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      const host = req.headers.host || `localhost:${PORT}`;
      const webReq = new Request(`${protocol}://${host}${req.originalUrl}`, {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        body: Readable.toWeb(req) as any,
        // @ts-ignore - Node fetch duplex stream option
        duplex: 'half'
      });

      const formData = await webReq.formData();
      const title = (formData.get('title') || '').toString().trim();
      const text = (formData.get('text') || '').toString().trim();
      const url = (formData.get('url') || '').toString().trim();

      const items: Array<{
        type: 'image' | 'video' | 'file';
        dataUrl: string;
        tempFileUrl?: string;
        filename: string;
        size: number;
        mimeType: string;
        error?: string;
      }> = [];

      for (const [, val] of formData.entries()) {
        if (val && typeof val === 'object' && 'arrayBuffer' in val && typeof (val as File).size === 'number' && (val as File).size > 0) {
          const f = val as File;
          const mime = f.type || 'application/octet-stream';
          const lowerName = (f.name || '').toLowerCase();
          let itemType: 'image' | 'video' | 'file' = 'file';
          if (mime.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp|bmp|heic|svg)$/.test(lowerName)) {
            itemType = 'image';
          } else if (mime.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi|m4v|3gp)$/.test(lowerName)) {
            itemType = 'video';
          }

          if (f.size > MAX_SHARED_BYTES) {
            items.push({
              type: itemType,
              dataUrl: '',
              filename: f.name || 'shared_file',
              size: f.size,
              mimeType: mime,
              error: `${itemType === 'video' ? 'Video' : 'File'} exceeds the 55MB sharing limit.`
            });
            continue;
          }

          const tempId = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
          const tmpPath = path.join(os.tmpdir(), `connexa_${tempId}`);

          if (typeof f.stream === 'function') {
            const writeStream = fs.createWriteStream(tmpPath);
            const reader = f.stream().getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  if (!writeStream.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
                    await new Promise<void>((r) => writeStream.once('drain', r));
                  }
                }
              }
              await new Promise<void>((resolve, reject) => {
                writeStream.end(() => resolve());
                writeStream.once('error', reject);
              });
            } finally {
              try {
                reader.releaseLock();
              } catch {
                // ignore
              }
            }
          } else {
            const buf = Buffer.from(await f.arrayBuffer());
            await fs.promises.writeFile(tmpPath, buf);
          }

          tempSharedFiles.set(tempId, {
            filePath: tmpPath,
            mimeType: mime,
            filename: f.name || 'shared_file',
            size: f.size,
            expiresAt: Date.now() + 5 * 60 * 1000
          });

          items.push({
            type: itemType,
            dataUrl: '',
            tempFileUrl: `/api/shared-temp/${tempId}`,
            filename: f.name || 'shared_file',
            size: f.size,
            mimeType: mime
          });
        }
      }

      if (items.length > 0) {
        const shareId = `share_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const onlyDocs = items.every(i => i.type === 'file');
        const recordJson = JSON.stringify({
          id: shareId,
          timestamp: Date.now(),
          type: onlyDocs ? 'file' : 'media',
          title,
          text,
          url,
          items
        }).replace(/</g, '\\u003c');

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(200).send(`<!doctype html><html><head><meta charset="utf-8"><title>Connexa Share</title></head><body style="background:#0f172a;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">Preparing shared content...<script>
(function(){
  var record = ${recordJson};
  function finish(){ window.location.replace('/?share_intent=universal&shared_id=' + encodeURIComponent(record.id)); }
  try {
    var req = indexedDB.open('connexa_share_target_db', 2);
    req.onupgradeneeded = function(e){
      var db = e.target.result;
      if (!db.objectStoreNames.contains('shares')) db.createObjectStore('shares', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('share_chunks')) {
        var cs = db.createObjectStore('share_chunks', { keyPath: 'key' });
        cs.createIndex('by_share', 'shareId', { unique: false });
      }
    };
    req.onsuccess = function(e){
      try {
        var db = e.target.result;
        var tx = db.transaction('shares', 'readwrite');
        tx.objectStore('shares').put(record);
        tx.oncomplete = finish;
        tx.onerror = finish;
      } catch (_) { finish(); }
    };
    req.onerror = finish;
  } catch (_) {
    try { localStorage.setItem('connexa_pending_universal_share', JSON.stringify(record)); } catch (__){}
    finish();
  }
})();
</script></body></html>`);
      }

      const sp = new URLSearchParams();
      sp.set('share_intent', 'universal');
      if (url) sp.set('shared_url', url);
      if (text) sp.set('shared_text', text);
      if (title) sp.set('shared_title', title);
      return res.redirect(303, `/?${sp.toString()}`);
    }

    const url = (req.body?.url || req.query?.url || '').toString();
    const text = (req.body?.text || req.query?.text || '').toString();
    const title = (req.body?.title || req.query?.title || '').toString();

    const sp = new URLSearchParams();
    if (url || text || title) sp.set('share_intent', 'universal');
    if (url) sp.set('shared_url', url);
    if (text) sp.set('shared_text', text);
    if (title) sp.set('shared_title', title);

    const queryStr = sp.toString();
    return res.redirect(303, queryStr ? `/?${queryStr}` : '/');
  } catch (err) {
    console.warn('Fallback /share-target POST error:', err);
    return res.redirect(303, '/');
  }
});

// Read Firebase applet configuration
let firebaseConfig: any = {};
try {
  const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    firebaseConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }
} catch (e) {
  console.warn('Could not read firebase-applet-config.json:', e);
}

// Manage Persistent VAPID Keys for Web Push
const VAPID_PATH = path.join(process.cwd(), 'vapid-keys.json');
let vapidKeys = {
  publicKey: '',
  privateKey: ''
};

try {
  if (fs.existsSync(VAPID_PATH)) {
    vapidKeys = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
  } else {
    vapidKeys = webpush.generateVAPIDKeys();
    fs.writeFileSync(VAPID_PATH, JSON.stringify(vapidKeys, null, 2), 'utf8');
    console.log('Generated new persistent VAPID keypair for Web Push.');
  }

  webpush.setVapidDetails(
    'mailto:support@connexa.messenger',
    vapidKeys.publicKey,
    vapidKeys.privateKey
  );
  console.log('Web Push VAPID configured successfully with public key:', vapidKeys.publicKey.slice(0, 15) + '...');
} catch (err) {
  console.warn('Failed to initialize Web Push VAPID:', err);
}

// Cached zero-write-unit Firestore write quota probe (prevents client @firebase/firestore 429 backoff loops)
let cachedFirestoreQuotaStatus: { writeQuotaAvailable: boolean; checkedAt: number } | null = null;

// 1. Health API & Firestore Write Quota Status API
app.get('/api/health', (_req, res) => {
  setMediaCorsHeaders(res);
  res.json({ status: 'ok', time: Date.now() });
});

app.get('/api/firestore-status', async (_req, res) => {
  setMediaCorsHeaders(res);
  const now = Date.now();
  if (cachedFirestoreQuotaStatus && now - cachedFirestoreQuotaStatus.checkedAt < 60000) {
    return res.json(cachedFirestoreQuotaStatus);
  }

  if (!firebaseConfig.projectId || !firebaseConfig.apiKey) {
    return res.json({ writeQuotaAvailable: true, checkedAt: now });
  }

  try {
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const probeUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents:commit?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}`;

    const resp = await fetch(probeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: `projects/${firebaseConfig.projectId}/databases/${dbId}/documents/_quota_probe/ping`,
              fields: {}
            }
          }
        ]
      })
    });

    // 429 RESOURCE_EXHAUSTED means free daily write units are exhausted.
    // 403 PERMISSION_DENIED means quota check passed with 0 write units consumed!
    const writeQuotaAvailable = resp.status !== 429;
    cachedFirestoreQuotaStatus = { writeQuotaAvailable, checkedAt: now };
    return res.json(cachedFirestoreQuotaStatus);
  } catch {
    return res.json({
      writeQuotaAvailable: cachedFirestoreQuotaStatus?.writeQuotaAvailable ?? true,
      checkedAt: now
    });
  }
});

// 2. High-Performance WebRTC ICE & TURN Relay Gateway API
app.get('/api/ice-servers', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');

  const customTurn = process.env.TURN_URL ? [{
    urls: process.env.TURN_URL.split(',').map(u => u.trim()),
    username: process.env.TURN_USERNAME || '',
    credential: process.env.TURN_CREDENTIAL || ''
  }] : [];

  res.json({
    iceServers: [
      // Primary Tier: Google Multi-Region STUN
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' },
      { urls: 'stun:stun4.l.google.com:19302' },
      // Secondary Tier: Cloudflare STUN
      { urls: 'stun:stun.cloudflare.com:3478' },
      // Tertiary Tier: OpenRelay Global Multi-Port TURN (UDP, TCP, and TLS Port 443 for Carrier NAT Bypass)
      {
        urls: [
          'stun:openrelay.metered.ca:80',
          'turn:openrelay.metered.ca:80',
          'turn:openrelay.metered.ca:443',
          'turns:openrelay.metered.ca:443?transport=tcp'
        ],
        username: process.env.TURN_USERNAME || 'openrelayproject',
        credential: process.env.TURN_CREDENTIAL || 'openrelayproject'
      },
      ...customTurn
    ],
    iceCandidatePoolSize: 10,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require'
  });
});

// 3. Call Ping / Latency Diagnostic API
app.get('/api/call/ping', (req, res) => {
  res.json({ pong: true, time: Date.now() });
});

// 4. VAPID Public Key API
app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// 3. Helper to fetch user tokens & subscriptions via Firestore REST
async function fetchRecipientTokensFromFirestore(uid: string): Promise<{
  subscriptions: any[];
  fcmTokens: string[];
}> {
  const result = {
    subscriptions: [] as any[],
    fcmTokens: [] as string[]
  };

  if (!firebaseConfig.projectId || !firebaseConfig.firestoreDatabaseId) {
    return result;
  }

  try {
    const firestoreUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents/users/${uid}?key=${firebaseConfig.apiKey}`;
    const resp = await fetch(firestoreUrl);
    if (!resp.ok) return result;

    const data = await resp.json();
    const fields = data.fields || {};

    // Extract pushSubscriptions map
    if (fields.pushSubscriptions?.mapValue?.fields) {
      const subsMap = fields.pushSubscriptions.mapValue.fields;
      for (const key of Object.keys(subsMap)) {
        const subObj = subsMap[key]?.mapValue?.fields;
        if (subObj?.endpoint?.stringValue) {
          result.subscriptions.push({
            endpoint: subObj.endpoint.stringValue,
            keys: {
              p256dh: subObj.keys?.mapValue?.fields?.p256dh?.stringValue || '',
              auth: subObj.keys?.mapValue?.fields?.auth?.stringValue || ''
            }
          });
        }
      }
    }

    // Extract pushTokens map (Android FCM / Native)
    if (fields.pushTokens?.mapValue?.fields) {
      const tokensMap = fields.pushTokens.mapValue.fields;
      for (const key of Object.keys(tokensMap)) {
        const tokObj = tokensMap[key]?.mapValue?.fields;
        const tokStr = tokObj?.token?.stringValue || key;
        if (tokStr) {
          result.fcmTokens.push(tokStr);
        }
      }
    }
  } catch (err) {
    console.warn(`Error fetching Firestore tokens for ${uid}:`, err);
  }

  // Also merge any tokens/subscriptions saved in the local relay store while Firestore write quota is exhausted
  const relayUser = relayStore.users[uid];
  if (relayUser) {
    if (relayUser.pushSubscriptions && typeof relayUser.pushSubscriptions === 'object') {
      for (const sub of Object.values(relayUser.pushSubscriptions) as any[]) {
        if (sub?.endpoint && sub?.keys?.p256dh && sub?.keys?.auth) {
          result.subscriptions.push({
            endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }
          });
        }
      }
    }
    if (relayUser.pushTokens && typeof relayUser.pushTokens === 'object') {
      for (const [k, tokObj] of Object.entries(relayUser.pushTokens) as [string, any][]) {
        const tokStr = tokObj?.token || k;
        if (tokStr) result.fcmTokens.push(tokStr);
      }
    }
  }

  return result;
}

// ============================================================================
// Persistent Real-Time Server Relay (Zero-Downtime Messaging, Social & Calls
// when Firestore free-tier daily write quota is exhausted)
// ============================================================================
interface RelayMessagePatch {
  reactions?: Record<string, string>;
  deletedFor?: string[];
  deletedForEveryone?: boolean;
  readByAdd?: string[];
}

interface RelayStoreShape {
  chats: Record<string, any>;
  messagesByChat: Record<string, Record<string, any>>;
  messagePatchesByChat: Record<string, Record<string, RelayMessagePatch>>;
  friendRequests: Record<string, any>;
  friends: Record<string, any>;
  users: Record<string, any>;
}

const RELAY_STORE_PATH = path.join(MEDIA_STORAGE_DIR, 'relay_store.json');

const relayStore: RelayStoreShape = (() => {
  const empty: RelayStoreShape = {
    chats: {},
    messagesByChat: {},
    messagePatchesByChat: {},
    friendRequests: {},
    friends: {},
    users: {}
  };
  try {
    if (fs.existsSync(RELAY_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(RELAY_STORE_PATH, 'utf8'));
      return {
        chats: parsed.chats || {},
        messagesByChat: parsed.messagesByChat || {},
        messagePatchesByChat: parsed.messagePatchesByChat || {},
        friendRequests: parsed.friendRequests || {},
        friends: parsed.friends || {},
        users: parsed.users || {}
      };
    }
  } catch (err) {
    console.warn('Could not load relay_store.json, starting fresh:', err);
  }
  return empty;
})();

let relayFlushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRelayStoreFlush() {
  if (relayFlushTimer) return;
  relayFlushTimer = setTimeout(async () => {
    relayFlushTimer = null;
    try {
      const tmp = `${RELAY_STORE_PATH}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(relayStore), 'utf8');
      await fs.promises.rename(tmp, RELAY_STORE_PATH);
    } catch (err) {
      console.warn('Relay store persist warning:', err);
    }
  }, 250);
}

// Ephemeral in-memory WebRTC call sessions & SSE client registry
const relayCalls = new Map<
  string,
  {
    session: any;
    callerCandidates: any[];
    recipientCandidates: any[];
    updatedAt: number;
  }
>();

setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, entry] of relayCalls.entries()) {
    if (entry.updatedAt < cutoff) {
      relayCalls.delete(id);
    }
  }
}, 60000).unref();

const sseClients = new Set<express.Response>();

function broadcastRelayEvent(type: string, payload: any) {
  const frame = `data: ${JSON.stringify({ type, payload, ts: Date.now() })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function ensureRelayChatMetadata(chatId: string, hintParticipants?: string[]): Promise<any> {
  if (relayStore.chats[chatId]?.participants?.length) {
    return relayStore.chats[chatId];
  }

  let fetchedChat: any = null;
  if (firebaseConfig.projectId && firebaseConfig.firestoreDatabaseId && firebaseConfig.apiKey) {
    try {
      const chatUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        firebaseConfig.projectId
      )}/databases/${encodeURIComponent(
        firebaseConfig.firestoreDatabaseId
      )}/documents/chats/${encodeURIComponent(chatId)}?key=${encodeURIComponent(firebaseConfig.apiKey)}`;
      const resp = await fetch(chatUrl);
      if (resp.ok) {
        const docJson = await resp.json();
        const f = docJson.fields || {};
        const participants = Array.isArray(f.participants?.arrayValue?.values)
          ? f.participants.arrayValue.values.map((v: any) => v.stringValue).filter(Boolean)
          : [];
        const unreadCounts: Record<string, number> = {};
        if (f.unreadCounts?.mapValue?.fields) {
          for (const [k, v] of Object.entries(f.unreadCounts.mapValue.fields) as [string, any][]) {
            unreadCounts[k] = Number(v.integerValue ?? v.doubleValue ?? 0);
          }
        }
        fetchedChat = {
          id: chatId,
          participants,
          isGroup: Boolean(f.isGroup?.booleanValue),
          groupName: f.groupName?.stringValue,
          groupAvatar: f.groupAvatar?.stringValue,
          unreadCounts
        };
      }
    } catch {
      // ignore REST lookup errors
    }
  }

  const existing = relayStore.chats[chatId] || {};
  const inferredParticipants =
    hintParticipants && hintParticipants.length > 0
      ? hintParticipants
      : fetchedChat?.participants?.length
        ? fetchedChat.participants
        : !existing.isGroup && chatId.includes('_')
          ? chatId.split('_').filter(Boolean)
          : [];

  const merged = {
    id: chatId,
    isGroup: fetchedChat?.isGroup ?? existing.isGroup ?? false,
    ...(fetchedChat?.groupName ? { groupName: fetchedChat.groupName } : {}),
    ...(fetchedChat?.groupAvatar ? { groupAvatar: fetchedChat.groupAvatar } : {}),
    unreadCounts: { ...(fetchedChat?.unreadCounts || {}), ...(existing.unreadCounts || {}) },
    ...existing,
    participants: existing.participants?.length ? existing.participants : inferredParticipants
  };

  relayStore.chats[chatId] = merged;
  return merged;
}

app.get('/api/relay/stream', (req, res) => {
  setMediaCorsHeaders(res);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

app.get('/api/relay/bootstrap', (req, res) => {
  setMediaCorsHeaders(res);
  const uid = String(req.query.uid || '').trim();
  const chats: Record<string, any> = {};
  for (const [chatId, chat] of Object.entries(relayStore.chats)) {
    if (!uid || (Array.isArray(chat.participants) && chat.participants.includes(uid))) {
      chats[chatId] = chat;
    }
  }

  const friendRequests: Record<string, any> = {};
  for (const [reqId, fr] of Object.entries(relayStore.friendRequests)) {
    if (!uid || fr.fromUid === uid || fr.toUid === uid || fr.deleted) {
      friendRequests[reqId] = fr;
    }
  }

  const friends: Record<string, any> = {};
  for (const [fId, rel] of Object.entries(relayStore.friends)) {
    if (!uid || (Array.isArray(rel.users) && rel.users.includes(uid)) || rel.deleted) {
      friends[fId] = rel;
    }
  }

  const incomingCalls: any[] = [];
  if (uid) {
    const now = Date.now();
    for (const entry of relayCalls.values()) {
      if (
        entry.session.recipientUid === uid &&
        entry.session.status === 'ringing' &&
        now - (entry.session.createdAt || 0) < 75000
      ) {
        incomingCalls.push(entry.session);
      }
    }
  }

  return res.json({
    chats,
    friendRequests,
    friends,
    users: relayStore.users,
    incomingCalls
  });
});

app.post('/api/relay/chats', (req, res) => {
  setMediaCorsHeaders(res);
  const body = req.body || {};
  const chatId = String(body.id || body.chatId || '').trim();
  if (!chatId) {
    return res.status(400).json({ error: 'chatId required' });
  }
  const now = Date.now();
  const prev = relayStore.chats[chatId] || { id: chatId, unreadCounts: {}, typing: {} };

  let participants = Array.isArray(body.participants)
    ? body.participants
    : Array.isArray(prev.participants)
      ? [...prev.participants]
      : [];

  if (Array.isArray(body.addParticipants)) {
    participants = Array.from(new Set([...participants, ...body.addParticipants]));
  }
  if (Array.isArray(body.removeParticipants)) {
    const removeSet = new Set(body.removeParticipants);
    participants = participants.filter((u: string) => !removeSet.has(u));
  }

  let adminUids = Array.isArray(body.adminUids)
    ? body.adminUids
    : Array.isArray(prev.adminUids)
      ? [...prev.adminUids]
      : undefined;
  if (Array.isArray(body.removeAdmins) && adminUids) {
    const removeSet = new Set(body.removeAdmins);
    adminUids = adminUids.filter((u: string) => !removeSet.has(u));
  }

  const updated = {
    ...prev,
    ...body,
    id: chatId,
    participants,
    ...(adminUids ? { adminUids } : {}),
    unreadCounts: {
      ...(prev.unreadCounts || {}),
      ...(body.unreadCounts || {})
    },
    lastMessageTime: body.lastMessageTime ?? prev.lastMessageTime ?? now,
    updatedAt: now
  };
  delete updated.addParticipants;
  delete updated.removeParticipants;
  delete updated.removeAdmins;
  delete updated.systemMessage;

  relayStore.chats[chatId] = updated;

  if (body.systemMessage && typeof body.systemMessage === 'object') {
    const sysId = body.systemMessage.id || `relay_sys_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const sysMsg = {
      ...body.systemMessage,
      id: sysId,
      chatId,
      timestamp: now
    };
    if (!relayStore.messagesByChat[chatId]) relayStore.messagesByChat[chatId] = {};
    relayStore.messagesByChat[chatId][sysId] = sysMsg;
    broadcastRelayEvent('message:upserted', { chatId, message: sysMsg });
  }

  scheduleRelayStoreFlush();
  broadcastRelayEvent('chat:updated', { chat: updated });
  return res.json({ ok: true, chat: updated });
});

app.get('/api/relay/chats/:chatId/messages', (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId } = req.params;
  const msgsMap = relayStore.messagesByChat[chatId] || {};
  const patches = relayStore.messagePatchesByChat[chatId] || {};
  const messages = Object.values(msgsMap).sort((a: any, b: any) => (a.timestamp || 0) - (b.timestamp || 0));
  return res.json({ messages, patches });
});

app.post('/api/relay/chats/:chatId/messages', async (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId } = req.params;
  const body = req.body || {};
  if (!chatId || !body.senderId) {
    return res.status(400).json({ error: 'chatId and senderId are required' });
  }

  const now = Date.now();
  const msgId =
    (typeof body.id === 'string' && body.id.trim()) ||
    `relay_${now}_${Math.random().toString(36).slice(2, 9)}`;

  const message = {
    id: msgId,
    chatId,
    senderId: body.senderId,
    senderName: body.senderName || 'User',
    senderPhoto: body.senderPhoto || '',
    text: body.text ?? '',
    type: body.type || 'text',
    ...(body.mediaUrl ? { mediaUrl: body.mediaUrl } : {}),
    ...(body.mediaThumbnail ? { mediaThumbnail: body.mediaThumbnail } : {}),
    ...(body.mediaDuration !== undefined ? { mediaDuration: body.mediaDuration } : {}),
    ...(body.mediaSize !== undefined ? { mediaSize: body.mediaSize, fileSize: body.mediaSize } : {}),
    ...(body.filename ? { filename: body.filename } : {}),
    ...(body.fileType ? { fileType: body.fileType } : {}),
    ...(body.clientUploadId ? { clientUploadId: body.clientUploadId } : {}),
    ...(body.isCallLog ? { isCallLog: true } : {}),
    ...(body.callId ? { callId: body.callId } : {}),
    ...(body.callType ? { callType: body.callType } : {}),
    ...(body.callStatus ? { callStatus: body.callStatus } : {}),
    ...(body.callDuration !== undefined ? { callDuration: body.callDuration } : {}),
    timestamp: now,
    readBy: Array.isArray(body.readBy) ? body.readBy : [body.senderId],
    reactions: body.reactions || {},
    deletedFor: []
  };

  if (!relayStore.messagesByChat[chatId]) {
    relayStore.messagesByChat[chatId] = {};
  }
  relayStore.messagesByChat[chatId][msgId] = message;

  const chatMeta = await ensureRelayChatMetadata(chatId, body.participants);
  const previewText = body.previewText || message.text || 'Attachment';
  const recipients = (chatMeta.participants || []).filter((p: string) => p !== body.senderId);
  const unreadCounts = { ...(chatMeta.unreadCounts || {}) };
  if (!body.isCallLog) {
    for (const rUid of recipients) {
      unreadCounts[rUid] = (Number(unreadCounts[rUid]) || 0) + 1;
    }
  }

  const updatedChat = {
    ...chatMeta,
    id: chatId,
    lastMessage: previewText,
    lastMessageSenderId: body.senderId,
    lastMessageTime: now,
    updatedAt: now,
    unreadCounts
  };
  relayStore.chats[chatId] = updatedChat;

  scheduleRelayStoreFlush();
  broadcastRelayEvent('message:upserted', { chatId, message });
  broadcastRelayEvent('chat:updated', { chat: updatedChat });

  return res.json({
    ok: true,
    message,
    chat: updatedChat,
    recipients
  });
});

app.post('/api/relay/chats/:chatId/read', (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId } = req.params;
  const uid = String(req.body?.uid || '').trim();
  const messageIds: string[] = Array.isArray(req.body?.messageIds) ? req.body.messageIds : [];
  if (!chatId || !uid) {
    return res.status(400).json({ error: 'chatId and uid required' });
  }

  if (relayStore.chats[chatId]) {
    relayStore.chats[chatId] = {
      ...relayStore.chats[chatId],
      unreadCounts: {
        ...(relayStore.chats[chatId].unreadCounts || {}),
        [uid]: 0
      }
    };
    broadcastRelayEvent('chat:updated', { chat: relayStore.chats[chatId] });
  } else {
    relayStore.chats[chatId] = {
      id: chatId,
      unreadCounts: { [uid]: 0 }
    };
    broadcastRelayEvent('chat:updated', { chat: relayStore.chats[chatId] });
  }

  const chatMsgs = relayStore.messagesByChat[chatId] || {};
  for (const msg of Object.values(chatMsgs) as any[]) {
    if (Array.isArray(msg.readBy) && !msg.readBy.includes(uid)) {
      msg.readBy.push(uid);
      broadcastRelayEvent('message:upserted', { chatId, message: msg });
    }
  }

  if (messageIds.length > 0) {
    if (!relayStore.messagePatchesByChat[chatId]) relayStore.messagePatchesByChat[chatId] = {};
    for (const mId of messageIds) {
      if (chatMsgs[mId]) continue;
      const patch = relayStore.messagePatchesByChat[chatId][mId] || {};
      const readByAdd = Array.from(new Set([...(patch.readByAdd || []), uid]));
      relayStore.messagePatchesByChat[chatId][mId] = { ...patch, readByAdd };
      broadcastRelayEvent('message:patched', {
        chatId,
        messageId: mId,
        patch: relayStore.messagePatchesByChat[chatId][mId]
      });
    }
  }

  scheduleRelayStoreFlush();
  return res.json({ ok: true });
});

app.post('/api/relay/chats/:chatId/typing', (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId } = req.params;
  const userId = String(req.body?.userId || '').trim();
  const isTyping = Boolean(req.body?.isTyping);
  if (chatId && userId) {
    broadcastRelayEvent('typing:updated', { chatId, userId, isTyping });
  }
  return res.json({ ok: true });
});

app.post('/api/relay/chats/:chatId/messages/:messageId/reaction', (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId, messageId } = req.params;
  const userId = String(req.body?.userId || '').trim();
  const emoji = String(req.body?.emoji || '').trim();
  const baseReactions: Record<string, string> = req.body?.baseReactions || {};
  if (!chatId || !messageId || !userId || !emoji) {
    return res.status(400).json({ error: 'Invalid reaction parameters' });
  }

  const relayMsg = relayStore.messagesByChat[chatId]?.[messageId];
  if (relayMsg) {
    const next = { ...(relayMsg.reactions || {}) };
    if (next[userId] === emoji) delete next[userId];
    else next[userId] = emoji;
    relayMsg.reactions = next;
    scheduleRelayStoreFlush();
    broadcastRelayEvent('message:upserted', { chatId, message: relayMsg });
    return res.json({ ok: true, reactions: next });
  }

  if (!relayStore.messagePatchesByChat[chatId]) relayStore.messagePatchesByChat[chatId] = {};
  const existingPatch = relayStore.messagePatchesByChat[chatId][messageId] || {};
  const next = { ...(existingPatch.reactions ?? baseReactions) };
  if (next[userId] === emoji) delete next[userId];
  else next[userId] = emoji;
  relayStore.messagePatchesByChat[chatId][messageId] = { ...existingPatch, reactions: next };
  scheduleRelayStoreFlush();
  broadcastRelayEvent('message:patched', {
    chatId,
    messageId,
    patch: relayStore.messagePatchesByChat[chatId][messageId]
  });
  return res.json({ ok: true, reactions: next });
});

app.post('/api/relay/chats/:chatId/messages/:messageId/delete', (req, res) => {
  setMediaCorsHeaders(res);
  const { chatId, messageId } = req.params;
  const mode = req.body?.mode === 'me' ? 'me' : 'everyone';
  const uid = String(req.body?.uid || '').trim();

  const relayMsg = relayStore.messagesByChat[chatId]?.[messageId];
  if (relayMsg) {
    if (mode === 'everyone') {
      delete relayStore.messagesByChat[chatId][messageId];
      if (!relayStore.messagePatchesByChat[chatId]) relayStore.messagePatchesByChat[chatId] = {};
      relayStore.messagePatchesByChat[chatId][messageId] = { deletedForEveryone: true };
      broadcastRelayEvent('message:patched', {
        chatId,
        messageId,
        patch: { deletedForEveryone: true }
      });
    } else if (uid) {
      relayMsg.deletedFor = Array.from(new Set([...(relayMsg.deletedFor || []), uid]));
      broadcastRelayEvent('message:upserted', { chatId, message: relayMsg });
    }
    scheduleRelayStoreFlush();
    return res.json({ ok: true });
  }

  if (!relayStore.messagePatchesByChat[chatId]) relayStore.messagePatchesByChat[chatId] = {};
  const prev = relayStore.messagePatchesByChat[chatId][messageId] || {};
  const nextPatch: RelayMessagePatch =
    mode === 'everyone'
      ? { ...prev, deletedForEveryone: true }
      : { ...prev, deletedFor: Array.from(new Set([...(prev.deletedFor || []), uid])) };
  relayStore.messagePatchesByChat[chatId][messageId] = nextPatch;
  scheduleRelayStoreFlush();
  broadcastRelayEvent('message:patched', { chatId, messageId, patch: nextPatch });
  return res.json({ ok: true });
});

app.post('/api/relay/friends/request', (req, res) => {
  setMediaCorsHeaders(res);
  const requestData = req.body?.request;
  if (!requestData?.id) return res.status(400).json({ error: 'Invalid request payload' });
  const saved = { ...requestData, createdAt: Date.now() };
  relayStore.friendRequests[saved.id] = saved;
  scheduleRelayStoreFlush();
  broadcastRelayEvent('friends:updated', { request: saved });
  return res.json({ ok: true, request: saved });
});

app.post('/api/relay/friends/accept', (req, res) => {
  setMediaCorsHeaders(res);
  const request = req.body?.request;
  if (!request?.fromUid || !request?.toUid) {
    return res.status(400).json({ error: 'Invalid friend request' });
  }
  const users = [request.fromUid, request.toUid].sort();
  const friendshipId = users.join('_');
  const relation = { id: friendshipId, users, createdAt: Date.now() };
  relayStore.friends[friendshipId] = relation;
  if (request.id) {
    relayStore.friendRequests[request.id] = { id: request.id, deleted: true };
  }
  scheduleRelayStoreFlush();
  broadcastRelayEvent('friends:updated', { friendship: relation, deletedRequestId: request.id });
  return res.json({ ok: true, friendship: relation });
});

app.post('/api/relay/friends/reject', (req, res) => {
  setMediaCorsHeaders(res);
  const requestId = String(req.body?.requestId || '').trim();
  if (!requestId) return res.status(400).json({ error: 'requestId required' });
  relayStore.friendRequests[requestId] = { id: requestId, deleted: true };
  scheduleRelayStoreFlush();
  broadcastRelayEvent('friends:updated', { deletedRequestId: requestId });
  return res.json({ ok: true });
});

app.post('/api/relay/friends/remove', (req, res) => {
  setMediaCorsHeaders(res);
  const friendshipId = String(req.body?.friendshipId || '').trim();
  if (!friendshipId) return res.status(400).json({ error: 'friendshipId required' });
  relayStore.friends[friendshipId] = { id: friendshipId, deleted: true };
  scheduleRelayStoreFlush();
  broadcastRelayEvent('friends:updated', { deletedFriendshipId: friendshipId });
  return res.json({ ok: true });
});

app.post('/api/relay/users/:uid', (req, res) => {
  setMediaCorsHeaders(res);
  const { uid } = req.params;
  if (!uid) return res.status(400).json({ error: 'uid required' });
  const prev = relayStore.users[uid] || { uid };
  const updates = req.body || {};
  const merged = {
    ...prev,
    ...updates,
    uid,
    pushTokens: { ...(prev.pushTokens || {}), ...(updates.pushTokens || {}) },
    pushSubscriptions: { ...(prev.pushSubscriptions || {}), ...(updates.pushSubscriptions || {}) },
    updatedAt: Date.now()
  };
  relayStore.users[uid] = merged;
  scheduleRelayStoreFlush();
  broadcastRelayEvent('user:updated', { uid, profile: merged });
  return res.json({ ok: true, profile: merged });
});

// Ephemeral WebRTC Signaling Relay for 1-on-1 Voice/Video Calls
app.post('/api/relay/calls', (req, res) => {
  setMediaCorsHeaders(res);
  const session = req.body?.session;
  if (!session?.callerUid || !session?.recipientUid) {
    return res.status(400).json({ error: 'Invalid call session' });
  }
  const now = Date.now();
  const callId = session.id || `call_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const fullSession = { ...session, id: callId, createdAt: now };
  relayCalls.set(callId, {
    session: fullSession,
    callerCandidates: [],
    recipientCandidates: [],
    updatedAt: now
  });
  broadcastRelayEvent('call:updated', { session: fullSession });
  return res.json({ ok: true, session: fullSession });
});

app.patch('/api/relay/calls/:callId', (req, res) => {
  setMediaCorsHeaders(res);
  const { callId } = req.params;
  const entry = relayCalls.get(callId);
  if (!entry) return res.status(404).json({ error: 'Call session not found' });
  const now = Date.now();
  entry.session = { ...entry.session, ...(req.body || {}), id: callId };
  entry.updatedAt = now;
  broadcastRelayEvent('call:updated', { session: entry.session });
  return res.json({ ok: true, session: entry.session });
});

app.post('/api/relay/calls/:callId/candidates', (req, res) => {
  setMediaCorsHeaders(res);
  const { callId } = req.params;
  const { role, candidate } = req.body || {};
  const entry = relayCalls.get(callId);
  if (!entry || !candidate) return res.status(404).json({ error: 'Call or candidate missing' });
  entry.updatedAt = Date.now();
  if (role === 'caller') entry.callerCandidates.push(candidate);
  else entry.recipientCandidates.push(candidate);
  broadcastRelayEvent('call:candidate', { callId, role, candidate });
  return res.json({ ok: true });
});

app.get('/api/relay/calls/:callId', (req, res) => {
  setMediaCorsHeaders(res);
  const entry = relayCalls.get(req.params.callId);
  if (!entry) return res.status(404).json({ error: 'Call not found' });
  return res.json({
    session: entry.session,
    callerCandidates: entry.callerCandidates,
    recipientCandidates: entry.recipientCandidates
  });
});

// 4. Send Push Notification API (Handles both Native Android & Web Push)
app.post('/api/send-push', async (req, res) => {
  try {
    const {
      recipientUids = [],
      title = 'Connexa Messenger',
      body = 'You have a new message',
      icon,
      badge,
      data = {},
      recipientTokens = [],
      recipientSubscriptions = []
    } = req.body;

    const allSubscriptions: any[] = [...recipientSubscriptions];
    const allFcmTokens: string[] = [...recipientTokens];

    // Fetch stored tokens from Firestore for each recipient if UIDs provided
    if (Array.isArray(recipientUids) && recipientUids.length > 0) {
      await Promise.all(
        recipientUids.map(async (uid: string) => {
          const fetched = await fetchRecipientTokensFromFirestore(uid);
          allSubscriptions.push(...fetched.subscriptions);
          allFcmTokens.push(...fetched.fcmTokens);
        })
      );
    }

    const payloadString = JSON.stringify({
      title,
      body,
      icon: icon || 'https://api.dicebear.com/7.x/bottts/svg?seed=connexa',
      badge: badge || icon || 'https://api.dicebear.com/7.x/bottts/svg?seed=connexa',
      tag: data.chatId ? `connexa-chat-${data.chatId}` : 'connexa-msg',
      data: {
        ...data,
        receivedAt: Date.now()
      }
    });

    let webPushedCount = 0;
    let fcmPushedCount = 0;

    // A. Dispatch Web Push notifications via web-push
    const uniqueSubs = Array.from(
      new Map(allSubscriptions.map(s => [s.endpoint, s])).values()
    );

    await Promise.all(
      uniqueSubs.map(async (sub) => {
        if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return;
        try {
          await webpush.sendNotification(sub, payloadString, {
            TTL: 60 * 60 * 24, // 24 hours
            urgency: 'high'
          });
          webPushedCount++;
        } catch (err: any) {
          if (err.statusCode === 410 || err.statusCode === 404) {
            console.log('Expired Web Push subscription endpoint:', sub.endpoint.slice(0, 35));
          } else {
            console.warn('Web push dispatch error:', err.message || err);
          }
        }
      })
    );

    // B. Dispatch to Android FCM devices
    const uniqueFcmTokens = Array.from(new Set(allFcmTokens));
    if (uniqueFcmTokens.length > 0 && firebaseConfig.apiKey) {
      await Promise.all(
        uniqueFcmTokens.map(async (token) => {
          try {
            // FCM Legacy / Direct Endpoint
            const fcmResp = await fetch('https://fcm.googleapis.com/fcm/send', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `key=${firebaseConfig.apiKey}`
              },
              body: JSON.stringify({
                to: token,
                priority: 'high',
                notification: {
                  title,
                  body,
                  sound: 'default',
                  icon: 'ic_launcher',
                  click_action: 'OPEN_CHAT',
                  channel_id: 'connexa_messages_channel'
                },
                data: {
                  ...data,
                  title,
                  body
                }
              })
            });

            if (fcmResp.ok) {
              fcmPushedCount++;
            }
          } catch (fcmErr) {
            console.warn('FCM dispatch error for token:', fcmErr);
          }
        })
      );
    }

    res.json({
      success: true,
      webPushedCount,
      fcmPushedCount,
      totalRecipients: recipientUids.length
    });
  } catch (err: any) {
    console.error('Push notification endpoint error:', err);
    res.status(500).json({ error: err.message || 'Failed to dispatch push notification' });
  }
});

// Vite middleware for development & Static serving in production
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.all('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Connexa High-Performance Server running on http://localhost:${PORT}`);
  });

  // Optimize server keep-alive timeouts to prevent connection drops on cellular / mobile
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
}

startServer();
