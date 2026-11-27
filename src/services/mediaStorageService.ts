import {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  writeBatch,
  serverTimestamp
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  FirestoreQuotaExceededError,
  ensureFirestoreWriteAllowed,
  isFirestoreWriteQuotaExhausted,
  isQuotaExceededError,
  markFirestoreWriteQuotaExhausted,
  resolveExpressApiBaseUrl
} from '../utils/firestoreQuotaGuard';

/**
 * Maximum allowed video size: 55 MB (57,671,680 bytes)
 */
export const MAX_VIDEO_SIZE_MB = 55;
export const MAX_VIDEO_SIZE_BYTES = MAX_VIDEO_SIZE_MB * 1024 * 1024;

/**
 * 528 KB (540,672 bytes) per raw binary chunk.
 * 540,672 is an exact multiple of 3, producing 720,896 Base64 characters (~704 KB)
 * with zero mid-stream '=' padding and staying well below Firestore's 1 MiB document cap.
 * A 55 MB video splits into at most 107 chunks.
 */
export const CHUNK_RAW_BYTES = 540672;
export const MAX_TOTAL_CHUNKS = Math.ceil(MAX_VIDEO_SIZE_BYTES / CHUNK_RAW_BYTES) + 5; // 112 safety ceiling
export const INLINE_BINARY_THRESHOLD_BYTES = 480 * 1024; // <= 480 KB raw stays inline
export const INLINE_DATA_URL_MAX_CHARS = 700000;
export const CHUNKED_MEDIA_PREFIX = 'connexa-media://';

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

function handleFirestorePermissionError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function rethrowIfPermissionDenied(error: unknown, operationType: OperationType, path: string): void {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.toLowerCase().includes('missing or insufficient permissions') || msg.toLowerCase().includes('permission-denied')) {
    handleFirestorePermissionError(error, operationType, path);
  }
}

export function isChunkedMediaUrl(url?: string | null): boolean {
  return Boolean(url && url.startsWith(CHUNKED_MEDIA_PREFIX));
}

export function isServerMediaUrl(url?: string | null): boolean {
  if (!url) return false;
  return url.startsWith('/api/media/') || url.includes('/api/media/');
}

export function extractMediaIdFromUrl(url: string): string {
  return url.slice(CHUNKED_MEDIA_PREFIX.length).trim();
}

function padChunkIndex(index: number): string {
  return String(index).padStart(4, '0');
}

/**
 * In-memory ObjectURL cache for zero-latency playback during session
 */
const memoryObjectUrlCache = new Map<string, { objectUrl: string; blob: Blob; mimeType: string; filename?: string }>();
const inFlightDownloads = new Map<string, Promise<{ objectUrl: string; blob: Blob; mimeType: string; filename?: string }>>();

const MEDIA_CACHE_DB_NAME = 'connexa_media_cache_db';
const MEDIA_CACHE_STORE = 'media_blobs';

function openMediaCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(MEDIA_CACHE_DB_NAME, 1);
    req.onupgradeneeded = (e: any) => {
      const database = e.target.result as IDBDatabase;
      if (!database.objectStoreNames.contains(MEDIA_CACHE_STORE)) {
        database.createObjectStore(MEDIA_CACHE_STORE, { keyPath: 'mediaId' });
      }
    };
    req.onsuccess = (e: any) => resolve(e.target.result as IDBDatabase);
    req.onerror = () => reject(req.error);
  });
}

export interface PreparedMediaSource {
  size: number;
  mimeType: string;
  filename: string;
  /** Pre-read 528 KB Uint8Array chunks in standard heap (immune to Android content:// expiration & Chromium ~48MB BlobRegistry cap) */
  chunks?: Uint8Array[];
  /** Native Android temp file ID in getCacheDir()/connexa_shared_cache — streamed chunk-by-chunk directly over JNI */
  nativeFileId?: string;
  /** Optional local ObjectURL for 0ms instant sender preview while uploading */
  localPreviewUrl?: string;
}

export interface UploadProgressStats {
  percent: number;
  bytesUploaded: number;
  totalBytes: number;
  speedBytesPerSec: number;
}

interface SpeculativeUploadSession {
  promise: Promise<string>;
  abortController: AbortController;
  stats: UploadProgressStats;
  listeners: Set<(percent: number, stats: UploadProgressStats) => void>;
  status: 'uploading' | 'done' | 'error' | 'aborted';
  resolvedUrl?: string;
}

const speculativeUploads = new WeakMap<PreparedMediaSource, SpeculativeUploadSession>();

export function getSpeculativeUploadStats(source?: PreparedMediaSource | null): UploadProgressStats | null {
  if (!source) return null;
  const session = speculativeUploads.get(source);
  if (!session || session.status === 'error' || session.status === 'aborted') return null;
  return session.stats;
}

export function subscribeSpeculativeUpload(
  source: PreparedMediaSource,
  listener: (percent: number, stats: UploadProgressStats) => void
): () => void {
  const session = speculativeUploads.get(source);
  if (!session) return () => {};
  session.listeners.add(listener);
  listener(session.stats.percent, session.stats);
  return () => {
    session.listeners.delete(listener);
  };
}

/**
 * Releases any native temporary file, aborts any cancelled speculative upload, and frees buffers
 */
export function releasePreparedMediaSource(source?: PreparedMediaSource | null): void {
  if (!source) return;
  const spec = speculativeUploads.get(source);
  if (spec && spec.status === 'uploading') {
    spec.status = 'aborted';
    spec.abortController.abort();
    speculativeUploads.delete(source);
  }
  if (source.nativeFileId && typeof window !== 'undefined') {
    try {
      const bridge = (window as any).ConnexaAndroidShare;
      if (bridge && typeof bridge.deleteSharedTempFile === 'function') {
        bridge.deleteSharedTempFile(source.nativeFileId);
      }
    } catch {
      // ignore
    }
    source.nativeFileId = undefined;
  }
}

function sanitizeOpfsKey(mediaId: string): string {
  return mediaId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

async function writeChunksToOpfsBlob(
  mediaId: string,
  chunks: Uint8Array[],
  mimeType: string
): Promise<{ blob: Blob; opfsKey: string } | null> {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('connexa_media_blobs', { create: true });
    const opfsKey = sanitizeOpfsKey(mediaId);
    const fileHandle = await dir.getFileHandle(opfsKey, { create: true });
    if (typeof (fileHandle as any).createWritable !== 'function') {
      return null;
    }
    const writable = await (fileHandle as any).createWritable();
    let expectedBytes = 0;
    for (const chunk of chunks) {
      if (chunk && chunk.byteLength > 0) {
        await writable.write(chunk);
        expectedBytes += chunk.byteLength;
      }
    }
    await writable.close();
    const diskFile = await fileHandle.getFile();
    if (diskFile.size !== expectedBytes || expectedBytes === 0) {
      return null;
    }
    return {
      blob: diskFile.slice(0, diskFile.size, mimeType),
      opfsKey
    };
  } catch {
    return null;
  }
}

async function readOpfsBlobByKey(opfsKey: string, mimeType: string): Promise<Blob | null> {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('connexa_media_blobs', { create: false });
    const fileHandle = await dir.getFileHandle(opfsKey, { create: false });
    const diskFile = await fileHandle.getFile();
    if (!diskFile || diskFile.size <= 0) return null;
    return diskFile.slice(0, diskFile.size, mimeType);
  } catch {
    return null;
  }
}

async function isBlobReadable(blob: Blob): Promise<boolean> {
  if (blob.size === 0) return false;
  try {
    const probe = blob.slice(0, Math.min(16, blob.size));
    const buf = await probe.arrayBuffer();
    return buf.byteLength > 0;
  } catch {
    return false;
  }
}

export async function cacheMediaBlobLocally(
  mediaId: string,
  blobOrChunks: Blob | Uint8Array[],
  mimeType?: string,
  filename?: string
): Promise<string> {
  const existing = memoryObjectUrlCache.get(mediaId);
  if (existing) {
    return existing.objectUrl;
  }

  const resolvedMime =
    mimeType ||
    (!Array.isArray(blobOrChunks) && blobOrChunks.type ? blobOrChunks.type : '') ||
    'video/mp4';

  let typedBlob: Blob | null = null;
  let opfsKey: string | undefined;

  try {
    if (Array.isArray(blobOrChunks)) {
      const totalBytes = blobOrChunks.reduce((sum, c) => sum + c.byteLength, 0);
      // For >20 MB videos/files, prefer OPFS disk-backed File so Chromium's RAM BlobRegistry (~45-48 MB limit on Android) is never exhausted
      if (totalBytes > 20 * 1024 * 1024) {
        const opfsRes = await writeChunksToOpfsBlob(mediaId, blobOrChunks, resolvedMime);
        if (opfsRes) {
          typedBlob = opfsRes.blob;
          opfsKey = opfsRes.opfsKey;
        }
      }
      if (!typedBlob) {
        typedBlob = new Blob(blobOrChunks as BlobPart[], { type: resolvedMime });
      }
    } else {
      typedBlob =
        blobOrChunks.type === resolvedMime
          ? blobOrChunks
          : new Blob([blobOrChunks], { type: resolvedMime });
    }
  } catch {
    return '';
  }

  if (!typedBlob || !(await isBlobReadable(typedBlob))) {
    return '';
  }

  let objectUrl = '';
  try {
    objectUrl = URL.createObjectURL(typedBlob);
    memoryObjectUrlCache.set(mediaId, {
      objectUrl,
      blob: typedBlob,
      mimeType: resolvedMime,
      filename
    });
  } catch {
    return '';
  }

  // Persist <= 20 MB Blobs directly in IndexedDB, or store lightweight OPFS pointer metadata for > 20 MB files
  if (typedBlob.size <= 20 * 1024 * 1024 || opfsKey) {
    try {
      const database = await openMediaCacheDb();
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        try {
          const tx = database.transaction(MEDIA_CACHE_STORE, 'readwrite');
          const store = tx.objectStore(MEDIA_CACHE_STORE);
          store.put(
            opfsKey
              ? {
                  mediaId,
                  opfsKey,
                  mimeType: resolvedMime,
                  filename: filename || '',
                  cachedAt: Date.now()
                }
              : {
                  mediaId,
                  blob: typedBlob,
                  mimeType: resolvedMime,
                  filename: filename || '',
                  cachedAt: Date.now()
                }
          );
          tx.oncomplete = done;
          tx.onerror = done;
          tx.onabort = done;
        } catch {
          done();
        }
      });
    } catch {
      // Non-fatal if IndexedDB quota is tight; in-memory objectUrl still works
    }
  }

  return objectUrl;
}

export function peekCachedMediaObjectUrl(mediaUrl?: string | null): string | null {
  if (!mediaUrl || !isChunkedMediaUrl(mediaUrl)) return null;
  const mediaId = extractMediaIdFromUrl(mediaUrl);
  return memoryObjectUrlCache.get(mediaId)?.objectUrl || null;
}

export async function getCachedMediaEntry(
  mediaUrl: string
): Promise<{ objectUrl: string; blob: Blob; mimeType: string; filename?: string } | null> {
  if (!isChunkedMediaUrl(mediaUrl)) return null;
  const mediaId = extractMediaIdFromUrl(mediaUrl);

  const mem = memoryObjectUrlCache.get(mediaId);
  if (mem) return mem;

  try {
    const database = await openMediaCacheDb();
    const record = await new Promise<any>((resolve) => {
      const tx = database.transaction(MEDIA_CACHE_STORE, 'readonly');
      const req = tx.objectStore(MEDIA_CACHE_STORE).get(mediaId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });

    if (record) {
      const mimeType = record.mimeType || 'video/mp4';
      let cachedBlob: Blob | null = null;
      if (record.opfsKey && typeof record.opfsKey === 'string') {
        cachedBlob = await readOpfsBlobByKey(record.opfsKey, mimeType);
      } else if (record.blob instanceof Blob) {
        cachedBlob = record.blob;
      }

      if (cachedBlob && (await isBlobReadable(cachedBlob))) {
        const objectUrl = URL.createObjectURL(cachedBlob);
        const entry = {
          objectUrl,
          blob: cachedBlob,
          mimeType,
          filename: record.filename || undefined
        };
        memoryObjectUrlCache.set(mediaId, entry);
        return entry;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * Convert an ArrayBuffer or Uint8Array (up to ~540 KB) to Base64 using native C++ SIMD toBase64() when available
 */
export function arrayBufferToBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (typeof (bytes as any).toBase64 === 'function') {
    return (bytes as any).toBase64();
  }
  const step = 0x8000; // 32 KB chunks for String.fromCharCode
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.length));
    parts.push(String.fromCharCode.apply(null, sub as unknown as number[]));
  }
  return btoa(parts.join(''));
}

/**
 * Convert a Base64 string chunk to a Uint8Array backed by a standard ArrayBuffer
 */
export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  if (typeof (Uint8Array as any).fromBase64 === 'function') {
    const arr = (Uint8Array as any).fromBase64(base64) as Uint8Array;
    if (arr.buffer instanceof ArrayBuffer) {
      return arr as Uint8Array<ArrayBuffer>;
    }
  }
  const binary = atob(base64);
  const len = binary.length;
  const buffer = new ArrayBuffer(len);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function readSliceViaFileReader(slice: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('FileReader did not return an ArrayBuffer.'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader failed to read slice.'));
    reader.onabort = () => reject(new Error('FileReader slice read aborted.'));
    reader.readAsArrayBuffer(slice);
  });
}

/**
 * Reads any ReadableStream<Uint8Array> sequentially into exact CHUNK_RAW_BYTES (528 KB) Uint8Array chunks
 * without ever allocating a contiguous 50 MB buffer or registering a 50 MB Blob in Chromium's BlobRegistry.
 */
export async function readReadableStreamIntoChunks(
  stream: ReadableStream<Uint8Array>,
  expectedSize?: number,
  onReadProgress?: (percent: number) => void
): Promise<{ chunks: Uint8Array[]; totalBytes: number }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let currentBuf = new Uint8Array(CHUNK_RAW_BYTES);
  let currentOffset = 0;
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      let srcOffset = 0;
      while (srcOffset < value.byteLength) {
        const spaceLeft = CHUNK_RAW_BYTES - currentOffset;
        const toCopy = Math.min(spaceLeft, value.byteLength - srcOffset);
        currentBuf.set(value.subarray(srcOffset, srcOffset + toCopy), currentOffset);
        currentOffset += toCopy;
        srcOffset += toCopy;
        totalBytes += toCopy;

        if (totalBytes > MAX_VIDEO_SIZE_BYTES) {
          throw new Error(
            `File is too large (${(totalBytes / (1024 * 1024)).toFixed(1)}MB). Maximum supported size is ${MAX_VIDEO_SIZE_MB}MB.`
          );
        }

        if (currentOffset === CHUNK_RAW_BYTES) {
          chunks.push(currentBuf);
          currentBuf = new Uint8Array(CHUNK_RAW_BYTES);
          currentOffset = 0;
        }
      }

      if (expectedSize && expectedSize > 0 && onReadProgress) {
        onReadProgress(Math.min(99, Math.round((totalBytes / expectedSize) * 100)));
      }
    }

    if (currentOffset > 0) {
      chunks.push(currentBuf.slice(0, currentOffset));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return { chunks, totalBytes };
}

/**
 * 3-tier resilient reader that converts a File/Blob (including 49-55 MB Android content:// URIs,
 * Photo Picker handles, and cloud-backed streams) into 528 KB Uint8Array chunks immediately while
 * the OS file descriptor is fresh.
 */
export async function readBlobIntoChunks(
  blob: Blob | File,
  onReadProgress?: (percent: number) => void
): Promise<Uint8Array[]> {
  if (blob.size > MAX_VIDEO_SIZE_BYTES) {
    throw new Error(
      `File is too large (${(blob.size / (1024 * 1024)).toFixed(1)}MB). Maximum supported size is ${MAX_VIDEO_SIZE_MB}MB.`
    );
  }

  // Tier 1: Sequential ReadableStream (works with non-seekable Android content:// pipes & avoids Blob.slice issues)
  if (typeof blob.stream === 'function') {
    try {
      const { chunks, totalBytes } = await readReadableStreamIntoChunks(
        blob.stream(),
        blob.size,
        onReadProgress
      );
      if (totalBytes > 0 && chunks.length > 0) {
        onReadProgress?.(100);
        return chunks;
      }
    } catch (streamErr: any) {
      if (streamErr?.message?.includes('Maximum supported size')) {
        throw streamErr;
      }
      console.warn('Stream chunk read fallback triggered:', streamErr);
    }
  }

  // Tier 2: Sequential 528 KB slice reader using FileReader + slice.arrayBuffer() fallback
  try {
    const totalChunks = Math.ceil(blob.size / CHUNK_RAW_BYTES);
    const chunks: Uint8Array[] = [];
    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * CHUNK_RAW_BYTES;
      const end = Math.min(start + CHUNK_RAW_BYTES, blob.size);
      const slice = blob.slice(start, end);

      let buf: ArrayBuffer;
      try {
        buf = await readSliceViaFileReader(slice);
      } catch {
        buf = await slice.arrayBuffer();
      }
      chunks.push(new Uint8Array(buf));
      onReadProgress?.(Math.min(99, Math.round(((idx + 1) / totalChunks) * 100)));
    }
    if (chunks.length > 0) {
      onReadProgress?.(100);
      return chunks;
    }
  } catch (sliceErr) {
    console.warn('Slice FileReader fallback triggered:', sliceErr);
  }

  // Tier 3: Response(blob).arrayBuffer() full sequential read partitioned into 528 KB chunks
  try {
    const fullBuffer = await new Response(blob).arrayBuffer();
    if (fullBuffer.byteLength > 0) {
      const chunks: Uint8Array[] = [];
      for (let offset = 0; offset < fullBuffer.byteLength; offset += CHUNK_RAW_BYTES) {
        const end = Math.min(offset + CHUNK_RAW_BYTES, fullBuffer.byteLength);
        chunks.push(new Uint8Array(fullBuffer.slice(offset, end)));
      }
      onReadProgress?.(100);
      return chunks;
    }
  } catch (respErr) {
    console.warn('Response(blob) fallback failed:', respErr);
  }

  throw new Error(
    'Unable to read the selected file because Android/browser revoked temporary access. Please select the video from your device storage and send again.'
  );
}

/**
 * Snapshots a File/Blob immediately upon selection/share into 528 KB Uint8Array chunks so
 * subsequent <input> resets, thumbnail generation, or delays in UniversalShareModal never cause NotReadableError.
 */
export async function prepareFileForUpload(
  file: File | Blob,
  filename?: string,
  mimeType?: string,
  onReadProgress?: (percent: number) => void
): Promise<PreparedMediaSource> {
  if (file.size > MAX_VIDEO_SIZE_BYTES) {
    throw new Error(
      `File is too large (${(file.size / (1024 * 1024)).toFixed(1)}MB). Maximum supported size is ${MAX_VIDEO_SIZE_MB}MB.`
    );
  }

  const chunks = await readBlobIntoChunks(file, onReadProgress);
  const actualBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const resolvedName =
    filename || (file instanceof File && file.name ? file.name : 'video.mp4');
  const resolvedMime =
    mimeType || file.type || (resolvedName.toLowerCase().endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream');

  return {
    size: actualBytes || file.size,
    mimeType: resolvedMime,
    filename: resolvedName,
    chunks
  };
}

/**
 * Convert a data: URL to 528 KB Uint8Array chunks without registering a huge Blob
 */
export async function dataUrlToChunks(dataUrl: string): Promise<{ chunks: Uint8Array[]; size: number; mimeType: string }> {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid media data URL.');
  }
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = header.match(/^data:([^;]+)/i);
  const mimeType = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const isBase64 = header.includes(';base64');

  if (!isBase64) {
    const resp = await fetch(dataUrl);
    const b = await resp.blob();
    const chunks = await readBlobIntoChunks(b);
    const size = chunks.reduce((s, c) => s + c.byteLength, 0);
    return { chunks, size, mimeType: b.type || mimeType };
  }

  const rawB64 = dataUrl.slice(commaIdx + 1);
  // 720,896 Base64 chars === 540,672 raw bytes (CHUNK_RAW_BYTES)
  const sliceChars = 720896;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let offset = 0; offset < rawB64.length; offset += sliceChars) {
    const partB64 = rawB64.slice(offset, offset + sliceChars);
    const arr = base64ToUint8Array(partB64);
    chunks.push(arr);
    size += arr.byteLength;
  }
  return { chunks, size, mimeType };
}

export async function dataUrlToBlob(dataUrl: string): Promise<{ blob: Blob; mimeType: string }> {
  const { chunks, mimeType } = await dataUrlToChunks(dataUrl);
  return { blob: new Blob(chunks as BlobPart[], { type: mimeType }), mimeType };
}

async function blobToInlineDataUrl(blob: Blob): Promise<string> {
  const chunks = await readBlobIntoChunks(blob);
  const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  const mime = blob.type || 'application/octet-stream';
  return `data:${mime};base64,${arrayBufferToBase64(merged)}`;
}

function chunksToInlineDataUrl(chunks: Uint8Array[], mimeType: string): string {
  const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return `data:${mimeType || 'application/octet-stream'};base64,${arrayBufferToBase64(merged)}`;
}

export interface UploadLargeMediaOptions {
  preparedSource?: PreparedMediaSource;
  blob?: Blob | File;
  dataUrl?: string;
  mimeType?: string;
  filename?: string;
  uploaderId: string;
  signal?: AbortSignal;
  onProgress?: (percent: number, stats?: UploadProgressStats) => void;
}

function getFirestoreRestConfig() {
  const projectId = firebaseConfig.projectId;
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  const apiKey = firebaseConfig.apiKey;
  return { projectId, databaseId, apiKey };
}

function uploadBinaryBlobViaXhr(params: {
  url: string;
  body: Blob | Uint8Array;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onBytesProgress?: (loaded: number, total: number) => void;
}): Promise<{ url?: string }> {
  const { url, body, headers = {}, signal, onBytesProgress } = params;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.timeout = 180000; // 3 min ceiling for 55MB over slow mobile data

    Object.entries(headers).forEach(([k, v]) => {
      xhr.setRequestHeader(k, v);
    });

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new DOMException('Upload aborted', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (xhr.upload && onBytesProgress) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onBytesProgress(ev.loaded, ev.total);
        }
      };
    }

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}');
          resolve(parsed);
        } catch {
          resolve({});
        }
      } else {
        reject(new Error(`Media server upload HTTP ${xhr.status}: ${xhr.responseText?.slice(0, 180) || ''}`));
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network error during binary media stream upload'));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('Media stream upload timed out'));
    };

    xhr.send(body as XMLHttpRequestBodyInit);
  });
}

function uploadBinaryChunkViaXhr(params: {
  url: string;
  chunk: Uint8Array;
  signal?: AbortSignal;
  onFraction?: (fraction: number) => void;
}): Promise<void> {
  const { url, chunk, signal, onFraction } = params;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = 60000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new DOMException('Upload aborted', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (xhr.upload && onFraction) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onFraction(Math.min(0.99, ev.loaded / ev.total));
        }
      };
    }

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        onFraction?.(1);
        resolve();
      } else {
        reject(new Error(`Chunk binary upload HTTP ${xhr.status}`));
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network error during binary chunk upload'));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('Binary chunk upload timed out'));
    };

    xhr.send(new Blob([chunk as BlobPart], { type: 'application/octet-stream' }));
  });
}

function commitChunksViaXhrRest(params: {
  mediaId: string;
  chunkPayloads: Array<{ index: number; docId: string; base64: string }>;
  idToken: string | null;
  signal?: AbortSignal;
  onRawBytesProgress?: (fractionComplete: number) => void;
}): Promise<void> {
  const { mediaId, chunkPayloads, idToken, signal, onRawBytesProgress } = params;
  const { projectId, databaseId, apiKey } = getFirestoreRestConfig();

  if (!projectId || !apiKey || typeof XMLHttpRequest === 'undefined') {
    return Promise.reject(new Error('REST XHR unavailable'));
  }

  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents:commit?key=${encodeURIComponent(apiKey)}`;

  const body = JSON.stringify({
    writes: chunkPayloads.map((item) => ({
      update: {
        name: `projects/${projectId}/databases/${databaseId}/documents/mediaAssets/${mediaId}/chunks/${item.docId}`,
        fields: {
          index: { integerValue: String(item.index) },
          data: { stringValue: item.base64 }
        }
      }
    }))
  });

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = 45000;
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (idToken) {
      xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
    }

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new DOMException('Upload aborted', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (xhr.upload && onRawBytesProgress) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onRawBytesProgress(Math.min(0.99, ev.loaded / ev.total));
        }
      };
    }

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        onRawBytesProgress?.(1);
        resolve();
      } else if (
        xhr.status === 429 ||
        (xhr.responseText && xhr.responseText.toLowerCase().includes('resource_exhausted'))
      ) {
        markFirestoreWriteQuotaExhausted();
        reject(new FirestoreQuotaExceededError());
      } else {
        reject(new Error(`Firestore REST commit HTTP ${xhr.status}: ${xhr.responseText?.slice(0, 200) || ''}`));
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network error during parallel chunk commit'));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('Timeout during parallel chunk commit'));
    };

    xhr.send(body);
  });
}

/**
 * Starts uploading a PreparedMediaSource immediately in the background ONLY when the zero-Firestore-write
 * binary media server (/api/media) is reachable. Never speculatively consumes Firestore write units!
 */
export function startSpeculativeMediaUpload(
  source?: PreparedMediaSource | null,
  uploaderId = 'anonymous'
): Promise<string> | null {
  if (!source || source.size <= INLINE_BINARY_THRESHOLD_BYTES) return null;

  const existing = speculativeUploads.get(source);
  if (existing && (existing.status === 'uploading' || existing.status === 'done')) {
    return existing.promise;
  }

  const abortController = new AbortController();
  const initialStats: UploadProgressStats = {
    percent: 1,
    bytesUploaded: 0,
    totalBytes: source.size,
    speedBytesPerSec: 0
  };

  const session: SpeculativeUploadSession = {
    promise: Promise.resolve(''),
    abortController,
    stats: initialStats,
    listeners: new Set(),
    status: 'uploading'
  };

  const notify = (pct: number, stats?: UploadProgressStats) => {
    const nextStats: UploadProgressStats = stats || {
      percent: pct,
      bytesUploaded: Math.round((pct / 100) * source.size),
      totalBytes: source.size,
      speedBytesPerSec: session.stats.speedBytesPerSec
    };
    session.stats = nextStats;
    session.listeners.forEach((cb) => {
      try {
        cb(nextStats.percent, nextStats);
      } catch {
        // ignore
      }
    });
  };

  session.promise = (async () => {
    const apiBase = await resolveExpressApiBaseUrl();
    if (apiBase === null) {
      // Never speculatively upload large videos into Firestore chunks before the user explicitly taps Send
      session.status = 'aborted';
      speculativeUploads.delete(source);
      throw new Error('Speculative upload skipped without binary media server');
    }

    return executeUploadLargeMedia({
      preparedSource: source,
      mimeType: source.mimeType,
      filename: source.filename,
      uploaderId,
      signal: abortController.signal,
      onProgress: notify
    });
  })()
    .then((url) => {
      session.status = 'done';
      session.resolvedUrl = url;
      notify(100, {
        percent: 100,
        bytesUploaded: source.size,
        totalBytes: source.size,
        speedBytesPerSec: session.stats.speedBytesPerSec
      });
      return url;
    })
    .catch((err) => {
      if (session.status !== 'aborted') {
        session.status = 'error';
      }
      speculativeUploads.delete(source);
      throw err;
    });

  // Prevent unhandled rejection noise if speculative upload skips/errors before user taps Send
  session.promise.catch(() => {});
  speculativeUploads.set(source, session);
  return session.promise;
}

/**
 * Uploads videos or large files (up to 55 MB):
 * 1. Primary path: Direct raw binary stream to `/api/media/:mediaId` (0 Firestore write units, 0% Base64 overhead, HTTP 206 Range playback).
 * 2. Fallback path (standalone offline/static builds): Guarded parallel HTTP/2 Firestore chunk commits with immediate 429 circuit-breaking.
 */
export async function uploadLargeMedia(options: UploadLargeMediaOptions): Promise<string> {
  if (options.preparedSource) {
    const spec = speculativeUploads.get(options.preparedSource);
    if (spec && (spec.status === 'uploading' || spec.status === 'done')) {
      if (spec.status === 'done' && spec.resolvedUrl) {
        options.onProgress?.(100, spec.stats);
        return spec.resolvedUrl;
      }

      const unsub = options.onProgress
        ? subscribeSpeculativeUpload(options.preparedSource, options.onProgress)
        : () => {};

      const onCallerAbort = () => {
        spec.status = 'aborted';
        spec.abortController.abort();
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onCallerAbort();
          unsub();
          throw new DOMException('Upload aborted', 'AbortError');
        }
        options.signal.addEventListener('abort', onCallerAbort, { once: true });
      }

      try {
        return await spec.promise;
      } catch (err: any) {
        if (options.signal?.aborted || err?.name === 'AbortError') {
          throw err;
        }
        if (isQuotaExceededError(err)) {
          throw err;
        }
        // If speculative upload skipped or had a transient network blip before Send, run foreground upload below
      } finally {
        unsub();
        if (options.signal) {
          options.signal.removeEventListener('abort', onCallerAbort);
        }
      }
    }
  }

  return executeUploadLargeMedia(options);
}

async function executeUploadLargeMedia(options: UploadLargeMediaOptions): Promise<string> {
  const { uploaderId, onProgress, signal } = options;

  const emitProgress = (pct: number, bytesUploaded: number, totalBytes: number, speedBytesPerSec: number) => {
    onProgress?.(pct, {
      percent: pct,
      bytesUploaded,
      totalBytes,
      speedBytesPerSec
    });
  };

  if (options.dataUrl && (isChunkedMediaUrl(options.dataUrl) || isServerMediaUrl(options.dataUrl))) {
    emitProgress(100, 0, 0, 0);
    return options.dataUrl;
  }

  if (signal?.aborted) {
    throw new DOMException('Upload aborted', 'AbortError');
  }

  const nativeBridge =
    typeof window !== 'undefined' ? (window as any).ConnexaAndroidShare : undefined;
  const nativeFileId = options.preparedSource?.nativeFileId;
  const canStreamNativeFile = Boolean(
    nativeFileId &&
      nativeBridge &&
      typeof nativeBridge.getSharedFileChunkBase64 === 'function'
  );

  let preReadChunks: Uint8Array[] | null = options.preparedSource?.chunks || null;
  let totalBytes = options.preparedSource?.size || 0;
  let resolvedMime =
    options.mimeType ||
    options.preparedSource?.mimeType ||
    options.blob?.type ||
    '';

  if (!canStreamNativeFile && !preReadChunks) {
    if (options.blob) {
      preReadChunks = await readBlobIntoChunks(options.blob);
      totalBytes = preReadChunks.reduce((sum, c) => sum + c.byteLength, 0);
      resolvedMime = resolvedMime || options.blob.type || '';
    } else if (options.dataUrl) {
      if (options.dataUrl.startsWith('data:') && options.dataUrl.length <= INLINE_DATA_URL_MAX_CHARS) {
        emitProgress(100, options.dataUrl.length, options.dataUrl.length, 0);
        return options.dataUrl;
      }
      if (options.dataUrl.startsWith('blob:')) {
        const resp = await fetch(options.dataUrl);
        const fetchedBlob = await resp.blob();
        preReadChunks = await readBlobIntoChunks(fetchedBlob);
        totalBytes = preReadChunks.reduce((sum, c) => sum + c.byteLength, 0);
        resolvedMime = resolvedMime || fetchedBlob.type || 'video/mp4';
      } else if (options.dataUrl.startsWith('data:')) {
        const converted = await dataUrlToChunks(options.dataUrl);
        preReadChunks = converted.chunks;
        totalBytes = converted.size;
        resolvedMime = resolvedMime || converted.mimeType;
      } else {
        emitProgress(100, 0, 0, 0);
        return options.dataUrl;
      }
    }
  }

  if (!canStreamNativeFile && (!preReadChunks || preReadChunks.length === 0 || totalBytes <= 0)) {
    throw new Error('No media data provided for upload.');
  }

  if (totalBytes > MAX_VIDEO_SIZE_BYTES) {
    throw new Error(
      `File is too large (${(totalBytes / (1024 * 1024)).toFixed(1)}MB). Maximum supported size is ${MAX_VIDEO_SIZE_MB}MB.`
    );
  }

  const finalMime = (resolvedMime || 'video/mp4').slice(0, 120);

  // Keep tiny files inline so small images/voice notes render with zero extra roundtrips
  if (!canStreamNativeFile && preReadChunks && totalBytes <= INLINE_BINARY_THRESHOLD_BYTES) {
    const inlineUrl =
      options.dataUrl && options.dataUrl.startsWith('data:') && options.dataUrl.length <= INLINE_DATA_URL_MAX_CHARS
        ? options.dataUrl
        : chunksToInlineDataUrl(preReadChunks, finalMime);
    emitProgress(100, totalBytes, totalBytes, 0);
    return inlineUrl;
  }

  const safeFilename = (
    options.filename ||
    options.preparedSource?.filename ||
    (options.blob instanceof File ? options.blob.name : '') ||
    (finalMime.startsWith('video/') ? 'video.mp4' : 'attachment')
  ).slice(0, 240);

  const totalChunks = canStreamNativeFile
    ? Math.ceil(totalBytes / CHUNK_RAW_BYTES)
    : preReadChunks!.length;

  const mediaId = `media_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const uploadStartTime = performance.now();

  emitProgress(2, 0, totalBytes, 0);

  // ============================================================================
  // PRIMARY PATH: Express Binary Stream Upload (/api/media/:mediaId)
  // Consumes 0 Firestore Write Units, 0% Base64 overhead, supports HTTP 206 Range!
  // ============================================================================
  const apiBase = await resolveExpressApiBaseUrl();
  if (apiBase !== null) {
    try {
      const buildResolvedMediaUrl = () => {
        if (apiBase) {
          return `${apiBase}/api/media/${mediaId}`;
        }
        if (
          typeof window !== 'undefined' &&
          window.location.origin.startsWith('http') &&
          !window.location.origin.includes('localhost:3000')
        ) {
          return `${window.location.origin}/api/media/${mediaId}`;
        }
        return `/api/media/${mediaId}`;
      };

      if (canStreamNativeFile && nativeFileId) {
        // Stream 528 KB raw binary chunks in parallel (6 workers) from Android JNI cache to /api/media/:mediaId/chunk
        const chunkBytesDone = new Float64Array(totalChunks);
        let nextChunkIdx = 0;
        let lastEmit = 0;

        const reportNativeProgress = (force = false) => {
          const now = performance.now();
          if (!force && now - lastEmit < 65) return;
          lastEmit = now;
          let sum = 0;
          for (let i = 0; i < chunkBytesDone.length; i++) sum += chunkBytesDone[i];
          const clamped = Math.min(totalBytes, Math.round(sum));
          const elapsed = Math.max(0.15, (now - uploadStartTime) / 1000);
          const pct = Math.min(98, Math.max(2, Math.round((clamped / totalBytes) * 96) + 2));
          emitProgress(pct, clamped, totalBytes, Math.round(clamped / elapsed));
        };

        const nativeWorkers = Array.from({ length: Math.min(6, totalChunks) }, async () => {
          while (nextChunkIdx < totalChunks) {
            if (signal?.aborted) throw new DOMException('Upload aborted', 'AbortError');
            const cIdx = nextChunkIdx++;
            const byteStart = cIdx * CHUNK_RAW_BYTES;
            const byteLen = Math.min(CHUNK_RAW_BYTES, totalBytes - byteStart);
            const b64 = nativeBridge.getSharedFileChunkBase64(nativeFileId, byteStart, byteLen);
            if (!b64 || typeof b64 !== 'string') {
              throw new Error(`Unable to read shared file chunk ${cIdx + 1}/${totalChunks}.`);
            }
            const rawBytes = base64ToUint8Array(b64);
            await uploadBinaryChunkViaXhr({
              url: `${apiBase}/api/media/${mediaId}/chunk?index=${cIdx}`,
              chunk: rawBytes,
              signal,
              onFraction: (frac) => {
                chunkBytesDone[cIdx] = byteLen * frac;
                reportNativeProgress(frac >= 1);
              }
            });
          }
        });

        await Promise.all(nativeWorkers);

        const completeResp = await fetch(`${apiBase}/api/media/${mediaId}/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: safeFilename,
            mimeType: finalMime,
            uploaderId: (uploaderId || 'anonymous').slice(0, 128)
          }),
          signal
        });
        if (!completeResp.ok) {
          throw new Error(`Finalize media HTTP ${completeResp.status}`);
        }

        if (options.preparedSource) {
          releasePreparedMediaSource(options.preparedSource);
        }
      } else {
        // Direct single-stream binary PUT (new Blob(preReadChunks) only holds lightweight pointers to existing Uint8Arrays!)
        const binaryBody =
          options.blob && options.blob.size === totalBytes
            ? options.blob
            : new Blob(preReadChunks! as BlobPart[], { type: finalMime });

        let lastEmit = 0;
        await uploadBinaryBlobViaXhr({
          url: `${apiBase}/api/media/${mediaId}`,
          body: binaryBody,
          headers: {
            'Content-Type': finalMime,
            'X-Media-Filename': encodeURIComponent(safeFilename),
            'X-Media-Mime': finalMime,
            'X-Media-Size': String(totalBytes),
            'X-Uploader-Id': (uploaderId || 'anonymous').slice(0, 128)
          },
          signal,
          onBytesProgress: (loaded, total) => {
            const now = performance.now();
            if (loaded < total && now - lastEmit < 60) return;
            lastEmit = now;
            const elapsed = Math.max(0.1, (now - uploadStartTime) / 1000);
            const speed = Math.round(loaded / elapsed);
            const pct = Math.min(99, Math.max(2, Math.round((loaded / total) * 97) + 2));
            emitProgress(pct, loaded, total, speed);
          }
        });
      }

      const totalSec = Math.max(0.1, (performance.now() - uploadStartTime) / 1000);
      emitProgress(100, totalBytes, totalBytes, Math.round(totalBytes / totalSec));
      return buildResolvedMediaUrl();
    } catch (serverErr: any) {
      if (signal?.aborted || serverErr?.name === 'AbortError') {
        throw serverErr;
      }
      if (serverErr?.message?.includes('55MB')) {
        throw serverErr;
      }
      console.warn('Binary media server upload failed, checking Firestore fallback:', serverErr);
    }
  }

  // ============================================================================
  // FALLBACK PATH: Guarded Firestore Chunked Upload (only when /api/media is unavailable)
  // ============================================================================
  await ensureFirestoreWriteAllowed();

  const assetPath = `mediaAssets/${mediaId}`;
  const assetRef = doc(db, 'mediaAssets', mediaId);

  if (options.preparedSource?.localPreviewUrl && !memoryObjectUrlCache.has(mediaId) && options.blob) {
    memoryObjectUrlCache.set(mediaId, {
      objectUrl: options.preparedSource.localPreviewUrl,
      blob: options.blob,
      mimeType: finalMime,
      filename: safeFilename
    });
  }

  const idTokenPromise = auth.currentUser
    ? auth.currentUser.getIdToken().catch(() => null)
    : Promise.resolve(null);

  const internalQuotaAbort = new AbortController();
  const isStopped = () => Boolean(signal?.aborted || internalQuotaAbort.signal.aborted);

  const manifestCreatePromise = setDoc(assetRef, {
    id: mediaId,
    uploaderId: (uploaderId || 'anonymous').slice(0, 128),
    mimeType: finalMime,
    filename: safeFilename,
    size: totalBytes,
    chunkSize: CHUNK_RAW_BYTES,
    totalChunks,
    status: 'uploading',
    createdAt: serverTimestamp()
  }).catch((err) => {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      internalQuotaAbort.abort();
      throw new FirestoreQuotaExceededError();
    }
    rethrowIfPermissionDenied(err, OperationType.CREATE, assetPath);
    throw err;
  });

  const BATCH_CHUNK_COUNT = 6;
  const batchRanges: Array<{ batchIdx: number; start: number; end: number; rawBytes: number }> = [];
  for (let i = 0, bIdx = 0; i < totalChunks; i += BATCH_CHUNK_COUNT, bIdx++) {
    const end = Math.min(i + BATCH_CHUNK_COUNT, totalChunks);
    const startByte = i * CHUNK_RAW_BYTES;
    const endByte = Math.min(totalBytes, end * CHUNK_RAW_BYTES);
    batchRanges.push({
      batchIdx: bIdx,
      start: i,
      end,
      rawBytes: Math.max(1, endByte - startByte)
    });
  }

  const batchBytesCompleted = new Float64Array(batchRanges.length);
  let lastReportTime = 0;

  const reportAggregateProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReportTime < 65) return;
    lastReportTime = now;

    let bytesDone = 0;
    for (let i = 0; i < batchBytesCompleted.length; i++) {
      bytesDone += batchBytesCompleted[i];
    }
    const clampedBytes = Math.min(totalBytes, Math.round(bytesDone));
    const elapsedSec = Math.max(0.15, (now - uploadStartTime) / 1000);
    const speed = Math.round(clampedBytes / elapsedSec);
    const pct = Math.min(98, Math.max(2, Math.round((clampedBytes / totalBytes) * 96) + 2));
    emitProgress(pct, clampedBytes, totalBytes, speed);
  };

  const getChunkBase64At = (idx: number): string => {
    if (canStreamNativeFile && nativeFileId) {
      const byteStart = idx * CHUNK_RAW_BYTES;
      const byteLen = Math.min(CHUNK_RAW_BYTES, totalBytes - byteStart);
      const b64 = nativeBridge.getSharedFileChunkBase64(nativeFileId, byteStart, byteLen);
      if (!b64 || typeof b64 !== 'string') {
        throw new Error(`Unable to read shared file chunk ${idx + 1}/${totalChunks}. Please share the video again.`);
      }
      return b64;
    }
    const chunkBytes = preReadChunks![idx];
    if (!chunkBytes || chunkBytes.byteLength === 0) {
      throw new Error(`Missing media chunk data at part ${idx + 1}/${totalChunks}.`);
    }
    return arrayBufferToBase64(chunkBytes);
  };

  const idToken = await idTokenPromise;
  let nextRangeIndex = 0;

  const uploadSingleRange = async (range: { batchIdx: number; start: number; end: number; rawBytes: number }) => {
    if (isStopped()) {
      if (isFirestoreWriteQuotaExhausted()) throw new FirestoreQuotaExceededError();
      throw new DOMException('Upload aborted', 'AbortError');
    }

    const chunkPayloads: Array<{ index: number; docId: string; base64: string }> = [];
    for (let idx = range.start; idx < range.end; idx++) {
      chunkPayloads.push({
        index: idx,
        docId: padChunkIndex(idx),
        base64: getChunkBase64At(idx)
      });
    }

    for (let restAttempt = 0; restAttempt < 2; restAttempt++) {
      try {
        await commitChunksViaXhrRest({
          mediaId,
          chunkPayloads,
          idToken,
          signal: signal || internalQuotaAbort.signal,
          onRawBytesProgress: (fraction) => {
            batchBytesCompleted[range.batchIdx] = range.rawBytes * fraction;
            reportAggregateProgress(fraction >= 1);
          }
        });
        batchBytesCompleted[range.batchIdx] = range.rawBytes;
        reportAggregateProgress(true);
        return;
      } catch (restErr: any) {
        if (isQuotaExceededError(restErr) || isFirestoreWriteQuotaExhausted()) {
          markFirestoreWriteQuotaExhausted();
          internalQuotaAbort.abort();
          throw new FirestoreQuotaExceededError();
        }
        if (signal?.aborted || restErr?.name === 'AbortError') {
          throw restErr;
        }
        if (restAttempt === 0) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }

    // Never fall back to Firestore Web SDK writeBatch/setDoc if quota is exhausted!
    if (isFirestoreWriteQuotaExhausted()) {
      internalQuotaAbort.abort();
      throw new FirestoreQuotaExceededError();
    }

    try {
      const batch = writeBatch(db);
      for (const item of chunkPayloads) {
        const chunkRef = doc(db, 'mediaAssets', mediaId, 'chunks', item.docId);
        batch.set(chunkRef, {
          index: item.index,
          data: item.base64
        });
      }
      await batch.commit();
      batchBytesCompleted[range.batchIdx] = range.rawBytes;
      reportAggregateProgress(true);
    } catch (batchErr) {
      if (isQuotaExceededError(batchErr)) {
        markFirestoreWriteQuotaExhausted();
        internalQuotaAbort.abort();
        throw new FirestoreQuotaExceededError();
      }
      rethrowIfPermissionDenied(batchErr, OperationType.WRITE, `${assetPath}/chunks`);
      throw batchErr;
    }
  };

  const WORKER_CONCURRENCY = 6;
  const workers = Array.from(
    { length: Math.min(WORKER_CONCURRENCY, batchRanges.length) },
    async () => {
      while (nextRangeIndex < batchRanges.length) {
        if (isStopped()) {
          if (isFirestoreWriteQuotaExhausted()) throw new FirestoreQuotaExceededError();
          throw new DOMException('Upload aborted', 'AbortError');
        }
        const current = batchRanges[nextRangeIndex++];
        await uploadSingleRange(current);
      }
    }
  );

  await Promise.all([manifestCreatePromise, ...workers]);

  await ensureFirestoreWriteAllowed();
  try {
    await updateDoc(assetRef, {
      status: 'ready'
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      throw new FirestoreQuotaExceededError();
    }
    rethrowIfPermissionDenied(err, OperationType.UPDATE, assetPath);
    throw err;
  }

  if (canStreamNativeFile && options.preparedSource) {
    releasePreparedMediaSource(options.preparedSource);
  } else if (preReadChunks) {
    const chunksSnapshot = preReadChunks.slice();
    void cacheMediaBlobLocally(mediaId, chunksSnapshot, finalMime, safeFilename).catch(() => {});
  }

  const totalSec = Math.max(0.1, (performance.now() - uploadStartTime) / 1000);
  emitProgress(100, totalBytes, totalBytes, Math.round(totalBytes / totalSec));
  return `${CHUNKED_MEDIA_PREFIX}${mediaId}`;
}

async function fetchChunkBatchViaRest(
  mediaId: string,
  indices: number[],
  idToken: string | null
): Promise<Map<number, Uint8Array> | null> {
  const { projectId, databaseId, apiKey } = getFirestoreRestConfig();
  if (!projectId || !apiKey || typeof fetch === 'undefined') return null;

  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents:batchGet?key=${encodeURIComponent(apiKey)}`;

  const docNames = indices.map(
    (idx) =>
      `projects/${projectId}/databases/${databaseId}/documents/mediaAssets/${mediaId}/chunks/${padChunkIndex(idx)}`
  );

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (idToken) {
    headers['Authorization'] = `Bearer ${idToken}`;
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ documents: docNames })
  });

  if (!resp.ok) return null;
  const results = (await resp.json()) as Array<{
    found?: {
      fields?: {
        index?: { integerValue?: string | number };
        data?: { stringValue?: string };
      };
    };
  }>;

  if (!Array.isArray(results)) return null;
  const decoded = new Map<number, Uint8Array>();
  for (const entry of results) {
    const fields = entry?.found?.fields;
    const rawIdx = fields?.index?.integerValue;
    const rawB64 = fields?.data?.stringValue;
    if (rawIdx !== undefined && rawB64) {
      const idx = Number(rawIdx);
      if (Number.isInteger(idx) && idx >= 0) {
        decoded.set(idx, base64ToUint8Array(rawB64));
      }
    }
  }
  return decoded.size === indices.length ? decoded : null;
}

/**
 * Downloads and reassembles a chunked media asset into a fast, seekable Blob ObjectURL
 * using parallel HTTP/2 batchGet streams (with automatic getDoc fallback).
 */
export async function resolveChunkedMediaToObjectUrl(
  mediaUrl: string,
  onProgress?: (percent: number) => void
): Promise<{ objectUrl: string; blob: Blob; mimeType: string; filename?: string }> {
  if (!isChunkedMediaUrl(mediaUrl)) {
    throw new Error('URL is not a chunked media reference.');
  }

  const cached = await getCachedMediaEntry(mediaUrl);
  if (cached) {
    onProgress?.(100);
    return cached;
  }

  const mediaId = extractMediaIdFromUrl(mediaUrl);
  const existingFlight = inFlightDownloads.get(mediaId);
  if (existingFlight) {
    return existingFlight;
  }

  const downloadPromise = (async () => {
    const assetPath = `mediaAssets/${mediaId}`;
    const assetRef = doc(db, 'mediaAssets', mediaId);

    const [assetSnap, idToken] = await Promise.all([
      getDoc(assetRef).catch((err) => {
        rethrowIfPermissionDenied(err, OperationType.GET, assetPath);
        throw err;
      }),
      auth.currentUser ? auth.currentUser.getIdToken().catch(() => null) : Promise.resolve(null)
    ]);

    if (!assetSnap.exists()) {
      throw new Error('Shared media file is no longer available.');
    }

    const meta = assetSnap.data() as {
      mimeType?: string;
      filename?: string;
      totalChunks?: number;
      status?: string;
    };

    const totalChunks = Number(meta.totalChunks || 0);
    if (totalChunks <= 0) {
      throw new Error('Invalid media metadata.');
    }

    const mimeType = meta.mimeType || 'video/mp4';
    const filename = meta.filename || undefined;
    const orderedChunks: Uint8Array[] = new Array(totalChunks);

    let loadedCount = 0;
    onProgress?.(2);

    const BATCH_GET_SIZE = 8;
    const batches: number[][] = [];
    for (let i = 0; i < totalChunks; i += BATCH_GET_SIZE) {
      const group: number[] = [];
      for (let j = i; j < Math.min(i + BATCH_GET_SIZE, totalChunks); j++) {
        group.push(j);
      }
      batches.push(group);
    }

    let nextBatchIdx = 0;
    const DOWNLOAD_WORKERS = 6;

    const workers = Array.from({ length: Math.min(DOWNLOAD_WORKERS, batches.length) }, async () => {
      while (nextBatchIdx < batches.length) {
        const group = batches[nextBatchIdx++];
        let resolvedViaRest = false;

        try {
          const batchMap = await fetchChunkBatchViaRest(mediaId, group, idToken);
          if (batchMap) {
            batchMap.forEach((bytes, idx) => {
              orderedChunks[idx] = bytes;
            });
            loadedCount += group.length;
            onProgress?.(Math.min(99, Math.max(3, Math.round((loadedCount / totalChunks) * 98))));
            resolvedViaRest = true;
          }
        } catch {
          // Fall back to SDK getDoc below
        }

        if (!resolvedViaRest) {
          await Promise.all(
            group.map(async (idx) => {
              const docId = padChunkIndex(idx);
              const chunkPath = `${assetPath}/chunks/${docId}`;
              const chunkRef = doc(db, 'mediaAssets', mediaId, 'chunks', docId);
              let attempt = 0;
              while (true) {
                try {
                  const snap = await getDoc(chunkRef);
                  if (!snap.exists()) {
                    throw new Error(`Missing media chunk ${idx + 1}/${totalChunks}`);
                  }
                  const chunkData = snap.data() as { data?: string };
                  if (!chunkData.data) {
                    throw new Error(`Empty media chunk ${idx + 1}/${totalChunks}`);
                  }
                  orderedChunks[idx] = base64ToUint8Array(chunkData.data);
                  loadedCount++;
                  onProgress?.(Math.min(99, Math.max(3, Math.round((loadedCount / totalChunks) * 98))));
                  break;
                } catch (err) {
                  rethrowIfPermissionDenied(err, OperationType.GET, chunkPath);
                  attempt++;
                  if (attempt >= 3) throw err;
                  await new Promise((r) => setTimeout(r, 300 * attempt));
                }
              }
            })
          );
        }
      }
    });

    await Promise.all(workers);

    const objectUrl = await cacheMediaBlobLocally(mediaId, orderedChunks, mimeType, filename);
    const cachedEntry = memoryObjectUrlCache.get(mediaId);
    const fullBlob = cachedEntry?.blob || new Blob(orderedChunks as BlobPart[], { type: mimeType });
    const finalUrl = objectUrl || URL.createObjectURL(fullBlob);
    onProgress?.(100);

    return {
      objectUrl: finalUrl,
      blob: fullBlob,
      mimeType,
      filename
    };
  })();

  inFlightDownloads.set(mediaId, downloadPromise);
  try {
    return await downloadPromise;
  } finally {
    inFlightDownloads.delete(mediaId);
  }
}
