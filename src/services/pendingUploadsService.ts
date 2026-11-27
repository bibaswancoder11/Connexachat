import { UserProfile } from '../types';
import { sendMessage } from './chatService';
import {
  PreparedMediaSource,
  uploadLargeMedia,
  releasePreparedMediaSource,
  getSpeculativeUploadStats,
  UploadProgressStats
} from './mediaStorageService';
import {
  isQuotaExceededError,
  QUOTA_USER_MESSAGE
} from '../utils/firestoreQuotaGuard';

export interface PendingOutgoingUpload {
  tempId: string;
  chatId: string;
  senderId: string;
  senderName: string;
  senderPhoto: string;
  text: string;
  type: 'video' | 'file' | 'image';
  filename?: string;
  mediaSize?: number;
  mediaDuration?: number;
  mediaThumbnail?: string;
  fileType?: string;
  progress: number;
  bytesUploaded: number;
  speedBytesPerSec: number;
  status: 'uploading' | 'error';
  error?: string;
  timestamp: number;
}

interface InternalUploadTask {
  record: PendingOutgoingUpload;
  abortController: AbortController;
  retryFn: () => void;
  cleanupFn: () => void;
}

const tasksById = new Map<string, InternalUploadTask>();
const chatListeners = new Map<string, Set<(uploads: PendingOutgoingUpload[]) => void>>();

function notifyChatListeners(chatId: string): void {
  const subs = chatListeners.get(chatId);
  if (!subs || subs.size === 0) return;
  const current = getPendingUploadsForChat(chatId);
  subs.forEach((cb) => {
    try {
      cb(current);
    } catch {
      // ignore
    }
  });
}

export function getPendingUploadsForChat(chatId: string): PendingOutgoingUpload[] {
  const list: PendingOutgoingUpload[] = [];
  tasksById.forEach((task) => {
    if (task.record.chatId === chatId) {
      list.push({ ...task.record });
    }
  });
  list.sort((a, b) => a.timestamp - b.timestamp);
  return list;
}

export function subscribePendingUploadsForChat(
  chatId: string,
  listener: (uploads: PendingOutgoingUpload[]) => void
): () => void {
  let subs = chatListeners.get(chatId);
  if (!subs) {
    subs = new Set();
    chatListeners.set(chatId, subs);
  }
  subs.add(listener);
  listener(getPendingUploadsForChat(chatId));

  return () => {
    const set = chatListeners.get(chatId);
    if (set) {
      set.delete(listener);
      if (set.size === 0) {
        chatListeners.delete(chatId);
      }
    }
  };
}

export function cancelPendingUpload(tempId: string): void {
  const task = tasksById.get(tempId);
  if (!task) return;
  const { chatId } = task.record;
  tasksById.delete(tempId);
  try {
    task.abortController.abort();
  } catch {
    // ignore
  }
  try {
    task.cleanupFn();
  } catch {
    // ignore
  }
  notifyChatListeners(chatId);
}

export function retryPendingUpload(tempId: string): void {
  const task = tasksById.get(tempId);
  if (!task || task.record.status !== 'error') return;
  task.retryFn();
}

export interface EnqueueSingleUploadParams {
  chatId: string;
  senderProfile: UserProfile;
  text: string;
  type: 'video' | 'file' | 'image';
  mediaUrl?: string;
  mediaBlob?: Blob | File;
  preparedSource?: PreparedMediaSource;
  mediaThumbnail?: string;
  mediaDuration?: number;
  mediaSize?: number;
  filename?: string;
  fileType?: string;
}

/**
 * Enqueues a single-chat media/document upload so the chat UI returns immediately (0ms wait)
 * while rendering a live WhatsApp-style uploading message bubble with real-time MB/s speed.
 */
export function enqueueSingleChatMediaUpload(params: EnqueueSingleUploadParams): string {
  const tempId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const specStats = getSpeculativeUploadStats(params.preparedSource);
  const totalBytes = params.mediaSize || params.preparedSource?.size || params.mediaBlob?.size || 0;

  let abortController = new AbortController();

  const record: PendingOutgoingUpload = {
    tempId,
    chatId: params.chatId,
    senderId: params.senderProfile.uid,
    senderName: params.senderProfile.displayName || 'User',
    senderPhoto: params.senderProfile.photoURL || '',
    text: params.text,
    type: params.type,
    filename: params.filename || params.preparedSource?.filename,
    mediaSize: totalBytes,
    mediaDuration: params.mediaDuration,
    mediaThumbnail: params.mediaThumbnail,
    fileType: params.fileType || params.preparedSource?.mimeType,
    progress: specStats ? Math.max(2, specStats.percent) : 2,
    bytesUploaded: specStats ? specStats.bytesUploaded : 0,
    speedBytesPerSec: specStats ? specStats.speedBytesPerSec : 0,
    status: 'uploading',
    timestamp: Date.now()
  };

  const runUpload = () => {
    abortController = new AbortController();
    const existingTask = tasksById.get(tempId);
    if (existingTask) {
      existingTask.abortController = abortController;
    }
    record.status = 'uploading';
    record.error = undefined;
    notifyChatListeners(params.chatId);

    const handleProgress = (pct: number, stats?: UploadProgressStats) => {
      if (!tasksById.has(tempId)) return;
      record.progress = Math.max(record.progress, Math.min(99, pct));
      if (stats) {
        record.bytesUploaded = stats.bytesUploaded;
        if (stats.speedBytesPerSec > 0) {
          record.speedBytesPerSec = stats.speedBytesPerSec;
        }
      }
      notifyChatListeners(params.chatId);
    };

    (async () => {
      const resolvedMediaUrl = await uploadLargeMedia({
        preparedSource: params.preparedSource,
        blob: params.mediaBlob,
        dataUrl: params.mediaUrl,
        mimeType: record.fileType || (params.type === 'video' ? 'video/mp4' : undefined),
        filename: record.filename,
        uploaderId: params.senderProfile.uid,
        signal: abortController.signal,
        onProgress: handleProgress
      });

      if (!tasksById.has(tempId)) return;
      record.progress = 99;
      notifyChatListeners(params.chatId);

      await sendMessage(
        params.chatId,
        params.senderProfile.uid,
        params.text,
        params.type,
        resolvedMediaUrl,
        params.senderProfile,
        {
          mediaThumbnail: params.mediaThumbnail,
          mediaDuration: params.mediaDuration,
          mediaSize: totalBytes || undefined,
          filename: record.filename,
          fileType: record.fileType,
          clientUploadId: tempId
        }
      );

      releasePreparedMediaSource(params.preparedSource);
      tasksById.delete(tempId);
      notifyChatListeners(params.chatId);
    })().catch((err: any) => {
      if (!tasksById.has(tempId) || abortController.signal.aborted || err?.name === 'AbortError') {
        return;
      }
      if (!isQuotaExceededError(err)) {
        console.warn('Background upload warning:', err);
      }
      record.status = 'error';
      record.error = isQuotaExceededError(err)
        ? QUOTA_USER_MESSAGE
        : err?.message || 'Upload interrupted. Tap retry.';
      notifyChatListeners(params.chatId);
    });

  };

  tasksById.set(tempId, {
    record,
    abortController,
    retryFn: runUpload,
    cleanupFn: () => {
      releasePreparedMediaSource(params.preparedSource);
    }
  });

  notifyChatListeners(params.chatId);
  runUpload();
  return tempId;
}

export interface MultiChatShareItemInput {
  type: 'image' | 'video' | 'file';
  dataUrl: string;
  file?: File | Blob;
  preparedSource?: PreparedMediaSource;
  mimeType?: string;
  thumbnailUrl?: string;
  duration?: number;
  filename?: string;
  size?: number;
}

/**
 * Enqueues one or more media/document items shared to 1..N target chats (UniversalShareModal / ShareMediaModal).
 * Uploads each large file ONLY ONCE (reusing any active speculative pre-upload!) while showing live progress bubbles
 * immediately in every target chat so the share modal closes in <100ms!
 */
export function enqueueMultiChatMediaShare(params: {
  targetChatIds: string[];
  senderProfile: UserProfile;
  caption: string;
  items: MultiChatShareItemInput[];
}): void {
  const { targetChatIds, senderProfile, caption, items } = params;
  if (targetChatIds.length === 0 || items.length === 0) return;

  items.forEach((item, itemIdx) => {
    const itemCaption = itemIdx === 0 ? caption.trim() : '';
    const specStats = getSpeculativeUploadStats(item.preparedSource);
    const totalBytes = item.size || item.preparedSource?.size || item.file?.size || 0;

    let sharedAbortController = new AbortController();
    let activeRecipientCount = targetChatIds.length;
    const chatTempIds = new Map<string, string>();

    const startSharedItemUpload = () => {
      sharedAbortController = new AbortController();
      chatTempIds.forEach((tId, cId) => {
        const t = tasksById.get(tId);
        if (t) {
          t.abortController = sharedAbortController;
          t.record.status = 'uploading';
          t.record.error = undefined;
          notifyChatListeners(cId);
        }
      });

      (async () => {
        const resolvedUrl = await uploadLargeMedia({
          preparedSource: item.preparedSource,
          blob: item.file,
          dataUrl: item.dataUrl,
          mimeType: item.mimeType,
          filename: item.filename,
          uploaderId: senderProfile.uid,
          signal: sharedAbortController.signal,
          onProgress: (pct, stats) => {
            chatTempIds.forEach((tId, cId) => {
              const t = tasksById.get(tId);
              if (!t) return;
              t.record.progress = Math.max(t.record.progress, Math.min(99, pct));
              if (stats) {
                t.record.bytesUploaded = stats.bytesUploaded;
                if (stats.speedBytesPerSec > 0) {
                  t.record.speedBytesPerSec = stats.speedBytesPerSec;
                }
              }
              notifyChatListeners(cId);
            });
          }
        });

        await Promise.all(
          Array.from(chatTempIds.entries()).map(async ([cId, tId]) => {
            if (!tasksById.has(tId)) return;
            await sendMessage(
              cId,
              senderProfile.uid,
              itemCaption,
              item.type,
              resolvedUrl,
              senderProfile,
              {
                mediaThumbnail: item.thumbnailUrl,
                mediaDuration: item.duration,
                mediaSize: totalBytes || undefined,
                filename: item.filename || (item.type === 'file' ? 'Document' : undefined),
                fileType: item.mimeType || (item.type === 'file' ? 'application/octet-stream' : undefined),
                clientUploadId: tId
              }
            );
            tasksById.delete(tId);
            notifyChatListeners(cId);
          })
        );
        releasePreparedMediaSource(item.preparedSource);
      })().catch((err: any) => {
        if (sharedAbortController.signal.aborted || err?.name === 'AbortError') {
          return;
        }
        if (!isQuotaExceededError(err)) {
          console.warn('Multi-chat background share warning:', err);
        }
        chatTempIds.forEach((tId, cId) => {
          const t = tasksById.get(tId);
          if (!t) return;
          t.record.status = 'error';
          t.record.error = isQuotaExceededError(err)
            ? QUOTA_USER_MESSAGE
            : err?.message || 'Upload interrupted. Tap retry.';
          notifyChatListeners(cId);
        });
      });
    };

    targetChatIds.forEach((chatId, rIdx) => {
      const tempId = `share_${Date.now()}_${itemIdx}_${rIdx}_${Math.random().toString(36).slice(2, 7)}`;
      chatTempIds.set(chatId, tempId);

      const record: PendingOutgoingUpload = {
        tempId,
        chatId,
        senderId: senderProfile.uid,
        senderName: senderProfile.displayName || 'User',
        senderPhoto: senderProfile.photoURL || '',
        text: itemCaption,
        type: item.type,
        filename: item.filename || item.preparedSource?.filename,
        mediaSize: totalBytes,
        mediaDuration: item.duration,
        mediaThumbnail: item.thumbnailUrl,
        fileType: item.mimeType || item.preparedSource?.mimeType,
        progress: specStats ? Math.max(2, specStats.percent) : 2,
        bytesUploaded: specStats ? specStats.bytesUploaded : 0,
        speedBytesPerSec: specStats ? specStats.speedBytesPerSec : 0,
        status: 'uploading',
        timestamp: Date.now() + itemIdx
      };

      tasksById.set(tempId, {
        record,
        abortController: sharedAbortController,
        retryFn: startSharedItemUpload,
        cleanupFn: () => {
          chatTempIds.delete(chatId);
          activeRecipientCount--;
          if (activeRecipientCount <= 0) {
            try {
              sharedAbortController.abort();
            } catch {
              // ignore
            }
            releasePreparedMediaSource(item.preparedSource);
          }
        }
      });

      notifyChatListeners(chatId);
    });

    startSharedItemUpload();
  });
}
