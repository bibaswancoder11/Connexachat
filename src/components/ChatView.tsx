import React, { useState, useEffect, useRef } from 'react';
import { 
  Send, 
  Image as ImageIcon, 
  Video as VideoIcon, 
  Mic, 
  Square, 
  Smile, 
  Trash2, 
  CheckCheck, 
  X, 
  ShieldAlert, 
  ShieldCheck,
  Play, 
  Pause, 
  Users2, 
  Info, 
  Check, 
  ArrowLeft, 
  Copy, 
  MoreVertical, 
  Download, 
  ZoomIn, 
  ZoomOut, 
  Maximize2, 
  Loader2, 
  ImageOff, 
  ExternalLink,
  Share2,
  UserX,
  Unlock,
  AlertTriangle,
  Camera,
  Film,
  Phone,
  PhoneCall,
  Link as LinkIcon,
  Globe,
  FileText,
  UserPlus,
  RotateCcw,
  Scissors
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { isUserOnline } from '../services/userService';
import { ChatRoom, ChatMessage, UserProfile } from '../types';
import { compressImage, downloadImageDataUrl } from '../utils/imageUtils';
import { 
  processVideoFile, 
  isSupportedVideoFile,
  requestMicrophonePermission, 
  requestCameraPermission, 
  downloadVideoDataUrl,
  formatMediaDuration,
  MAX_VIDEO_SIZE_BYTES,
  MAX_VIDEO_SIZE_MB,
  VideoMetadata 
} from '../utils/mediaUtils';
import {
  isChunkedMediaUrl,
  isServerMediaUrl,
  prepareFileForUpload,
  releasePreparedMediaSource,
  startSpeculativeMediaUpload,
  subscribeSpeculativeUpload
} from '../services/mediaStorageService';
import {
  PendingOutgoingUpload,
  subscribePendingUploadsForChat,
  enqueueSingleChatMediaUpload,
  cancelPendingUpload,
  retryPendingUpload
} from '../services/pendingUploadsService';
import { 
  subscribeToMessages, 
  sendMessage, 
  markChatAsRead, 
  setTypingIndicator, 
  toggleMessageReaction, 
  deleteMessage,
  deleteMessageForEveryone,
  deleteMessageForMe,
  clearAllCallLogsInChat
} from '../services/chatService';
import { 
  isUserBlockedLocally, 
  blockUserLocally, 
  unblockUserLocally, 
  subscribeToBlockedUsers 
} from '../services/blockService';
import { sendFriendRequest } from '../services/friendService';
import { GroupInfoModal } from './GroupInfoModal';
import { EnlargeableAvatar } from './EnlargeableAvatar';
import { VideoPlayerMessage } from './VideoPlayerMessage';
import { AudioVoiceMessage } from './AudioVoiceMessage';
import { ShareMediaModal } from './ShareMediaModal';
import { ShareLinkModal } from './ShareLinkModal';
import { EmojiPickerPopup } from './EmojiPickerPopup';
import { VideoTrimModal } from './VideoTrimModal';
import { getEmojiInfo } from '../utils/emojiUtils';
import { 
  openUrlInBrowser, 
  normalizeUrl, 
  extractUrlsFromText, 
  getDomainFromUrl, 
  URL_REGEX 
} from '../utils/urlUtils';

interface ChatViewProps {
  chat: ChatRoom;
  friends: UserProfile[];
  chats?: ChatRoom[];
  onGroupLeft?: () => void;
  onBackToChats?: () => void;
  onStartCall?: (type: 'audio' | 'video') => void;
}

const EMOJI_REACTIONS = ['❤️', '👍', '😂', '🔥', '😮'];

export const ChatView: React.FC<ChatViewProps> = ({ 
  chat, 
  friends, 
  chats = [], 
  onGroupLeft, 
  onBackToChats,
  onStartCall
}) => {
  const { userProfile } = useAuth();
  const isGroup = chat.isGroup;
  const otherUser = chat.otherUser;
  const isAcceptedFriend = isGroup || Boolean(otherUser && friends.some(f => f.uid === otherUser.uid));
  const [friendRequestSent, setFriendRequestSent] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  
  // Audio Voice Recording State
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [mediaRecorder, setMediaRecorder] = useState<MediaRecorder | null>(null);
  
  // Media Attachments & Upload Progress
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [selectedVideo, setSelectedVideo] = useState<VideoMetadata | null>(null);
  const [stagedPreUploadPct, setStagedPreUploadPct] = useState<number | null>(null);
  const [pendingUploads, setPendingUploads] = useState<PendingOutgoingUpload[]>([]);
  const [isProcessingMedia, setIsProcessingMedia] = useState(false);
  const [mediaProcessingLabel, setMediaProcessingLabel] = useState('');
  const [uploadProgressPercent, setUploadProgressPercent] = useState<number | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [videoToTrim, setVideoToTrim] = useState<{ file: File | Blob; filename?: string } | null>(null);
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);

  // Fullscreen Lightbox
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [previewVideo, setPreviewVideo] = useState<string | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [failedImageIds, setFailedImageIds] = useState<{ [msgId: string]: boolean }>({});

  // Local Blocking State
  const [isBlocked, setIsBlocked] = useState<boolean>(false);
  const [showBlockConfirmModal, setShowBlockConfirmModal] = useState(false);

  // Chat UI states
  const [showEmojiPicker, setShowEmojiPicker] = useState<string | null>(null); // messageId
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [showGroupInfoModal, setShowGroupInfoModal] = useState(false);
  const [showShareMediaModal, setShowShareMediaModal] = useState(false);
  const [confirmDeleteModal, setConfirmDeleteModal] = useState<{ 
    id: string; 
    text: string; 
    isCallLog?: boolean; 
    callId?: string; 
    canDeleteForEveryone?: boolean; 
  } | null>(null);
  const [showClearCallLogsModal, setShowClearCallLogsModal] = useState(false);
  const [isClearingCallLogs, setIsClearingCallLogs] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [showShareLinkModal, setShowShareLinkModal] = useState(false);
  const [linkToShare, setLinkToShare] = useState<{ url: string; title?: string; text?: string } | null>(null);
  const [showInputEmojiPicker, setShowInputEmojiPicker] = useState(false);

  const handleShareLink = async (url: string) => {
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Shared Link from Connexa', url });
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
      }
    }
    setLinkToShare({ url });
    setShowShareLinkModal(true);
  };

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const recordingTimerRef = useRef<any>(null);

  // Keyboard shortcut listener for Lightbox (ESC to close)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewImage) {
          setPreviewImage(null);
          setLightboxZoom(1);
        }
        if (previewVideo) {
          setPreviewVideo(null);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewImage, previewVideo]);

  // Subscribe to blocked users changes
  useEffect(() => {
    if (!userProfile?.uid || isGroup || !otherUser?.uid) {
      setIsBlocked(false);
      return;
    }

    const checkBlocked = () => {
      setIsBlocked(isUserBlockedLocally(userProfile.uid, otherUser.uid));
    };

    checkBlocked();
    const unsub = subscribeToBlockedUsers(userProfile.uid, () => {
      checkBlocked();
    });

    return () => unsub();
  }, [userProfile?.uid, otherUser?.uid, isGroup]);

  // Subscribe to real-time messages
  useEffect(() => {
    if (!chat.id || !userProfile) return;

    // Mark read (only updates chat doc if unread count > 0)
    const currentUnread = chat.unreadCounts?.[userProfile.uid] ?? 0;
    void markChatAsRead(chat.id, userProfile.uid, currentUnread);

    const unsubscribe = subscribeToMessages(chat.id, (msgs) => {
      setMessages(msgs);
    });

    const unsubPending = subscribePendingUploadsForChat(chat.id, (items) => {
      setPendingUploads(items);
    });

    return () => {
      unsubscribe();
      unsubPending();
    };
  }, [chat.id, userProfile]);

  // Track speculative pre-upload progress while a video is staged in the attachment preview bar
  useEffect(() => {
    if (!selectedVideo?.preparedSource || !userProfile?.uid) {
      setStagedPreUploadPct(null);
      return;
    }
    startSpeculativeMediaUpload(selectedVideo.preparedSource, userProfile.uid);
    return subscribeSpeculativeUpload(selectedVideo.preparedSource, (pct) => {
      setStagedPreUploadPct(pct);
    });
  }, [selectedVideo, userProfile?.uid]);

  const prevPendingCountRef = useRef(0);

  // Scroll to bottom on new messages or newly queued background uploads
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    if (pendingUploads.length > prevPendingCountRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
    prevPendingCountRef.current = pendingUploads.length;
  }, [pendingUploads.length]);

  // Typing indicator trigger
  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setInputText(e.target.value);
    if (chat.id && userProfile && !isBlocked) {
      setTypingIndicator(chat.id, userProfile.uid, e.target.value.length > 0);
    }
  };

  // Insert selected emoji at cursor position
  const handleSelectEmoji = (emoji: string) => {
    const input = textInputRef.current;
    if (input) {
      const start = input.selectionStart ?? inputText.length;
      const end = input.selectionEnd ?? inputText.length;
      const newText = inputText.substring(0, start) + emoji + inputText.substring(end);
      setInputText(newText);
      setTimeout(() => {
        input.focus();
        input.setSelectionRange(start + emoji.length, start + emoji.length);
      }, 0);
    } else {
      setInputText(prev => prev + emoji);
    }

    if (chat.id && userProfile && !isBlocked) {
      setTypingIndicator(chat.id, userProfile.uid, true);
    }
  };

  // Quick 1-tap send directly for emojis
  const handleQuickSendEmoji = async (emoji: string) => {
    if (!userProfile || !chat.id || isBlocked) return;
    setShowInputEmojiPicker(false);
    try {
      await sendMessage(chat.id, userProfile.uid, emoji, 'text', undefined, userProfile);
    } catch (err) {
      console.error('Error sending emoji message:', err);
    }
  };

  // Process & compress an image file before attaching
  const processAndSetImageFile = async (file: File) => {
    setMediaError(null);
    if (!file.type.startsWith('image/')) {
      setMediaError('Please select a valid image file (PNG, JPG, WebP, GIF).');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setMediaError('Image file is too large. Please select an image under 20MB.');
      return;
    }
    setIsProcessingMedia(true);
    setMediaProcessingLabel('Optimizing photo...');
    try {
      const compressed = await compressImage(file, {
        maxWidth: 1200,
        maxHeight: 1200,
        quality: 0.82
      });
      if (selectedVideo?.preparedSource) {
        releasePreparedMediaSource(selectedVideo.preparedSource);
      }
      setSelectedImage(compressed);
      setSelectedVideo(null);
    } catch (err) {
      console.error('Failed to process image:', err);
      setMediaError('Could not process image. Please try another photo.');
    } finally {
      setIsProcessingMedia(false);
      setMediaProcessingLabel('');
      if (imageInputRef.current) imageInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
    }
  };

  // Process a video file (up to 55MB) before attaching
  const processAndSetVideoFile = async (file: File) => {
    setMediaError(null);
    if (!isSupportedVideoFile(file, file.name)) {
      setMediaError('Please select a valid video file (MP4, WebM, MOV, MKV, 3GP).');
      if (videoInputRef.current) videoInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
      return;
    }
    if (file.size > MAX_VIDEO_SIZE_BYTES) {
      if (videoInputRef.current) videoInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
      setVideoToTrim({ file, filename: file.name });
      return;
    }
    setIsProcessingMedia(true);
    setUploadProgressPercent(0);
    setMediaProcessingLabel('Reading video (0%)...');
    try {
      const meta = await processVideoFile(file, MAX_VIDEO_SIZE_BYTES, (pct) => {
        setUploadProgressPercent(pct);
        setMediaProcessingLabel(pct < 100 ? `Reading video (${pct}%)...` : 'Preparing video preview...');
      });
      if (selectedVideo?.preparedSource) {
        releasePreparedMediaSource(selectedVideo.preparedSource);
      }
      if (meta.preparedSource && userProfile?.uid) {
        startSpeculativeMediaUpload(meta.preparedSource, userProfile.uid);
      }
      setSelectedVideo(meta);
      setSelectedImage(null);
    } catch (err: any) {
      console.error('Failed to process video:', err);
      setMediaError(err.message || 'Could not process video file.');
    } finally {
      setIsProcessingMedia(false);
      setUploadProgressPercent(null);
      setMediaProcessingLabel('');
      if (videoInputRef.current) videoInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
    }
  };

  // Handle Image File Input
  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processAndSetImageFile(file);
    }
  };

  // Process & send document files (PDF, Word, TXT, Excel, ZIP, etc. up to 55MB) instantaneously in background
  const processAndSendDocumentFile = async (file: File) => {
    if (!userProfile || !chat.id || isBlocked) return;
    setMediaError(null);
    if (file.size > MAX_VIDEO_SIZE_BYTES) {
      setMediaError(`File size (${(file.size / (1024 * 1024)).toFixed(1)}MB) exceeds the ${MAX_VIDEO_SIZE_MB}MB limit.`);
      if (documentInputRef.current) documentInputRef.current.value = '';
      return;
    }

    setIsProcessingMedia(true);
    setUploadProgressPercent(0);
    setMediaProcessingLabel(`Preparing ${file.name}...`);
    try {
      const preparedDoc = await prepareFileForUpload(
        file,
        file.name,
        file.type || 'application/octet-stream',
        (pct) => {
          setUploadProgressPercent(pct);
          setMediaProcessingLabel(`Preparing ${file.name} (${pct}%)...`);
        }
      );
      setIsProcessingMedia(false);
      setUploadProgressPercent(null);
      setMediaProcessingLabel('');

      enqueueSingleChatMediaUpload({
        chatId: chat.id,
        senderProfile: userProfile,
        text: '',
        type: 'file',
        mediaBlob: file,
        preparedSource: preparedDoc,
        filename: file.name,
        mediaSize: preparedDoc.size || file.size,
        fileType: preparedDoc.mimeType || file.type || 'application/octet-stream'
      });
    } catch (err: any) {
      console.warn('Failed to attach document:', err);
      setMediaError(err?.message || 'Could not upload document file.');
    } finally {
      setIsProcessingMedia(false);
      setUploadProgressPercent(null);
      setMediaProcessingLabel('');
      if (documentInputRef.current) documentInputRef.current.value = '';
    }
  };

  const handleDocumentSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processAndSendDocumentFile(file);
    }
  };

  // Handle Video File Input
  const handleVideoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processAndSetVideoFile(file);
    }
  };

  // Clipboard paste image/video support
  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') === 0) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          processAndSetImageFile(file);
          break;
        }
      } else if (items[i].type.indexOf('video') === 0) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          processAndSetVideoFile(file);
          break;
        }
      }
    }
  };

  // Drag and drop media handlers
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingOver) setIsDraggingOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0];
      if (file.type.startsWith('image/')) {
        processAndSetImageFile(file);
      } else if (isSupportedVideoFile(file, file.name)) {
        processAndSetVideoFile(file);
      } else {
        processAndSendDocumentFile(file);
      }
    }
  };

  // Send Text / Image / Video Message (videos up to 55MB streamed in chunks with live progress)
  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isBlocked) {
      setMediaError('You have blocked this user. Please unblock them before sending messages.');
      return;
    }
    if ((!inputText.trim() && !selectedImage && !selectedVideo) || !userProfile || !chat.id || isProcessingMedia) return;

    setMediaError(null);
    const textToSend = inputText.trim();
    const imgToSend = selectedImage;
    const vidToSend = selectedVideo;

    setInputText('');
    setSelectedImage(null);
    setSelectedVideo(null);
    setShowAttachMenu(false);
    setShowInputEmojiPicker(false);
    setTypingIndicator(chat.id, userProfile.uid, false);

    try {
      if (imgToSend) {
        await sendMessage(chat.id, userProfile.uid, textToSend, 'image', imgToSend, userProfile, {
          participants: chat.participants
        });
      } else if (vidToSend) {
        // Instant 0ms WhatsApp-style background send: unlocks chat immediately while parallel streams finish!
        enqueueSingleChatMediaUpload({
          chatId: chat.id,
          senderProfile: userProfile,
          text: textToSend,
          type: 'video',
          mediaUrl: vidToSend.dataUrl,
          mediaBlob: vidToSend.file,
          preparedSource: vidToSend.preparedSource,
          mediaThumbnail: vidToSend.thumbnailUrl,
          mediaDuration: vidToSend.duration,
          mediaSize: vidToSend.size,
          filename: vidToSend.filename,
          fileType: vidToSend.mimeType
        });
      } else {
        await sendMessage(chat.id, userProfile.uid, textToSend, 'text', undefined, userProfile, {
          participants: chat.participants
        });
      }
    } catch (err: any) {
      console.warn('Could not send message:', err);
      setMediaError(err?.message || 'Failed to send message. Please check your connection and try again.');
    }
  };

  // Audio Voice Note Recording with Permissions
  const startRecording = async () => {
    if (isBlocked) {
      setMediaError('You have blocked this user. Unblock them first to send voice notes.');
      return;
    }

    const perm = await requestMicrophonePermission();
    if (!perm.granted) {
      setMediaError(perm.error || 'Microphone access is required to send voice notes.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];

      recorder.ondataavailable = (e) => chunks.push(e.data);
      recorder.onstop = async () => {
        const blob = new Blob(chunks, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onloadend = async () => {
          if (typeof reader.result === 'string' && userProfile && chat.id) {
            try {
              await sendMessage(chat.id, userProfile.uid, 'Voice Note', 'audio', reader.result, userProfile, {
                participants: chat.participants
              });
            } catch (err: any) {
              console.warn('Could not send voice note:', err);
              setMediaError(err?.message || 'Could not send voice note.');
            }
          }
        };
        reader.readAsDataURL(blob);
        stream.getTracks().forEach(track => track.stop());
      };

      recorder.start();
      setMediaRecorder(recorder);
      setIsRecording(true);
      setRecordingTime(0);

      recordingTimerRef.current = setInterval(() => {
        setRecordingTime(prev => prev + 1);
      }, 1000);
    } catch (err) {
      setMediaError('Microphone access is required to record voice notes.');
    }
  };

  const stopRecording = () => {
    if (mediaRecorder && isRecording) {
      mediaRecorder.stop();
      setIsRecording(false);
      clearInterval(recordingTimerRef.current);
    }
  };

  const handleToggleBlock = () => {
    if (!userProfile || !otherUser) return;
    if (isBlocked) {
      unblockUserLocally(userProfile.uid, otherUser.uid);
      setIsBlocked(false);
      setShowHeaderMenu(false);
    } else {
      setShowBlockConfirmModal(true);
      setShowHeaderMenu(false);
    }
  };

  const confirmBlock = () => {
    if (!userProfile || !otherUser) return;
    blockUserLocally(userProfile.uid, otherUser);
    setIsBlocked(true);
    setShowBlockConfirmModal(false);
  };

  const formatTimestamp = (timestamp: any) => {
    if (!timestamp) return '';
    const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  // Compute active typing users
  const typingUserUids = Object.entries(chat.typing || {})
    .filter(([uid, isTyping]) => isTyping && uid !== userProfile?.uid)
    .map(([uid]) => uid);

  let typingText = '';
  if (typingUserUids.length > 0) {
    if (isGroup) {
      const names = typingUserUids.map(uid => chat.participantProfiles?.[uid]?.displayName || 'Member');
      if (names.length === 1) typingText = `${names[0]} is typing...`;
      else if (names.length === 2) typingText = `${names[0]} & ${names[1]} are typing...`;
      else typingText = `Several members are typing...`;
    } else {
      typingText = `${otherUser?.displayName || 'Friend'} is typing...`;
    }
  }

  // Filter messages hidden for current user (delete for me)
  const visibleMessages = messages.filter(msg => {
    if (!userProfile) return true;
    if (msg.deletedFor && msg.deletedFor.includes(userProfile.uid)) {
      return false;
    }
    return true;
  });

  const handleDeleteForEveryone = async () => {
    if (!chat.id || !confirmDeleteModal) return;
    setIsDeleting(true);
    try {
      await deleteMessageForEveryone(chat.id, confirmDeleteModal.id, confirmDeleteModal.callId);
    } catch (err: any) {
      console.warn('Error deleting message for everyone:', err);
      setMediaError(err?.message || 'Could not delete message.');
    } finally {
      setIsDeleting(false);
      setConfirmDeleteModal(null);
    }
  };

  const handleDeleteForMe = async () => {
    if (!chat.id || !confirmDeleteModal || !userProfile) return;
    setIsDeleting(true);
    try {
      await deleteMessageForMe(chat.id, confirmDeleteModal.id, userProfile.uid, chat.participants || []);
    } catch (err: any) {
      console.warn('Error deleting message for me:', err);
      setMediaError(err?.message || 'Could not delete message.');
    } finally {
      setIsDeleting(false);
      setConfirmDeleteModal(null);
    }
  };

  const handleClearCallLogs = async (mode: 'both' | 'me') => {
    if (!chat.id || !userProfile) return;
    setIsClearingCallLogs(true);
    try {
      await clearAllCallLogsInChat(chat.id, userProfile.uid, mode, chat.participants || []);
    } catch (err: any) {
      console.warn('Error clearing call logs:', err);
      setMediaError(err?.message || 'Could not clear call logs.');
    } finally {
      setIsClearingCallLogs(false);
      setShowClearCallLogsModal(false);
    }
  };

  const title = isGroup ? (chat.groupName || 'Group Chat') : (otherUser?.displayName || 'Friend');
  const avatarUrl = isGroup
    ? (chat.groupAvatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${chat.id}`)
    : (otherUser?.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${chat.id}`);

  return (
    <div 
      className="flex-1 flex flex-col h-full bg-slate-50 dark:bg-slate-950 overflow-hidden relative"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag Over Visual Overlay */}
      {isDraggingOver && (
        <div className="absolute inset-0 z-40 bg-blue-600/90 backdrop-blur-xs flex flex-col items-center justify-center text-white space-y-3 p-6 pointer-events-none animate-in fade-in duration-150">
          <div className="p-4 bg-white/20 rounded-full animate-bounce">
            <ImageIcon className="w-10 h-10 text-white" />
          </div>
          <h3 className="text-lg font-bold">Drop Photos or Videos to Share</h3>
          <p className="text-xs text-blue-100">Release file to attach media to this chat</p>
        </div>
      )}
      
      {/* Top Chat Header */}
      <div className="px-2.5 sm:px-4 md:px-6 py-2.5 sm:py-3.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shadow-2xs z-10 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1 mr-2">
          {onBackToChats && (
            <button
              onClick={onBackToChats}
              className="md:hidden p-1.5 -ml-1 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
              title="Back to Chats"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
          )}
          <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0 flex-1">
            <EnlargeableAvatar
              src={avatarUrl}
              alt={title}
              name={title}
              userProfile={!isGroup ? otherUser : undefined}
              isGroup={isGroup}
              memberCount={chat.participants?.length}
              showStatusBadge={!isGroup}
              showGroupBadge={isGroup}
              sizeClass="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl shrink-0"
            />

            <div 
              onClick={() => isGroup && setShowGroupInfoModal(true)}
              className={`min-w-0 flex-1 ${isGroup ? 'cursor-pointer hover:opacity-90 transition-opacity' : ''}`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <h3 className="font-bold text-sm text-slate-900 dark:text-white truncate">
                  {title}
                </h3>
                {!isGroup && otherUser && (
                  <span className="text-[11px] font-mono text-blue-600 dark:text-blue-400 font-semibold shrink-0 hidden xs:inline">
                    @{otherUser.username}
                  </span>
                )}
              </div>

              {isGroup ? (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium flex items-center gap-1 truncate">
                  <span>{chat.participants?.length || 0} members • Click for info</span>
                </p>
              ) : isBlocked ? (
                <p className="text-[11px] text-rose-500 font-medium flex items-center gap-1 truncate">
                  <UserX className="w-3 h-3 shrink-0" />
                  <span className="truncate">Blocked on this device</span>
                </p>
              ) : isUserOnline(otherUser) ? (
                <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  <span>Online</span>
                </p>
              ) : (
                <p className="text-[11px] text-slate-400 dark:text-slate-500 font-medium flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400 shrink-0" />
                  <span>Offline</span>
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Action icons */}
        <div className="flex items-center gap-0.5 sm:gap-1 relative shrink-0">
          {/* 1-on-1 HD Voice & Video Calling Buttons */}
          {!isGroup && otherUser && isAcceptedFriend && !isBlocked && (
            <>
              <button
                type="button"
                onClick={() => onStartCall?.('audio')}
                className="p-2 text-slate-600 hover:text-emerald-600 dark:text-slate-300 dark:hover:text-emerald-400 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                title="Voice Call"
              >
                <Phone className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => onStartCall?.('video')}
                className="p-2 text-slate-600 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                title="Video Call"
              >
                <VideoIcon className="w-4 h-4" />
              </button>
            </>
          )}

          {/* Share Media across friends/groups button */}
          <button
            type="button"
            onClick={() => setShowShareMediaModal(true)}
            className="p-2 text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            title="Share media with multiple friends or groups"
          >
            <Share2 className="w-4 h-4" />
          </button>

          {isGroup ? (
            <div className="flex items-center gap-1">
              <button
                onClick={() => setShowGroupInfoModal(true)}
                className="p-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl transition-all flex items-center gap-1.5 text-xs font-semibold"
              >
                <Info className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span className="hidden sm:inline">Group Info</span>
              </button>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowHeaderMenu(!showHeaderMenu)}
                  className="p-2 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  title="Group Options"
                >
                  <MoreVertical className="w-5 h-5" />
                </button>

                {showHeaderMenu && (
                  <div 
                    className="absolute right-0 top-full mt-1.5 w-48 bg-white dark:bg-slate-800 rounded-2xl shadow-xl border border-slate-200 dark:border-slate-700 p-1.5 z-30 animate-in fade-in slide-in-from-top-1 duration-150"
                    onClick={() => setShowHeaderMenu(false)}
                  >
                    <button
                      type="button"
                      onClick={() => setShowShareMediaModal(true)}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl transition-colors"
                    >
                      <Share2 className="w-4 h-4 text-blue-500" />
                      <span>Share Photos/Videos</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setShowHeaderMenu(false);
                        setShowClearCallLogsModal(true);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-xl transition-colors"
                    >
                      <Trash2 className="w-4 h-4 text-rose-500" />
                      <span>Clear Call Logs</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowHeaderMenu(!showHeaderMenu)}
                className="p-2 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                title="Options"
              >
                <MoreVertical className="w-5 h-5" />
              </button>

              {/* Header Dropdown Menu */}
              {showHeaderMenu && (
                <div 
                  className="absolute right-0 top-full mt-1.5 w-48 bg-white dark:bg-slate-800 rounded-2xl shadow-xl border border-slate-200 dark:border-slate-700 p-1.5 z-30 animate-in fade-in slide-in-from-top-1 duration-150"
                  onClick={() => setShowHeaderMenu(false)}
                >
                  <button
                    type="button"
                    onClick={handleToggleBlock}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold rounded-xl transition-colors ${
                      isBlocked
                        ? 'text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                        : 'text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                    }`}
                  >
                    {isBlocked ? (
                      <>
                        <Unlock className="w-4 h-4" />
                        <span>Unblock User</span>
                      </>
                    ) : (
                      <>
                        <UserX className="w-4 h-4" />
                        <span>Block User</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowShareMediaModal(true)}
                    className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl transition-colors"
                  >
                    <Share2 className="w-4 h-4 text-blue-500" />
                    <span>Share Photos/Videos</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShowHeaderMenu(false);
                      setShowClearCallLogsModal(true);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-xl transition-colors"
                  >
                    <Trash2 className="w-4 h-4 text-rose-500" />
                    <span>Clear Call Logs</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Message Stream */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-4">
        {visibleMessages.length === 0 && pendingUploads.filter(p => !messages.some(m => m.clientUploadId === p.tempId)).length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3">
            <div className="p-4 bg-blue-100 dark:bg-blue-950/60 rounded-3xl text-blue-600 dark:text-blue-400">
              <Smile className="w-8 h-8" />
            </div>
            <p className="text-sm font-bold text-slate-700 dark:text-slate-300">
              {isGroup ? `Welcome to ${title}!` : `Say Hi to ${title}!`}
            </p>
            <p className="text-xs text-slate-400 max-w-xs">
              {isGroup
                ? 'Send your first message or media clip to kick off the conversation.'
                : 'This is the beginning of your direct message history on Connexa.'}
            </p>
          </div>
        ) : (
          visibleMessages.map((msg) => {
            if (msg.type === 'system') {
              const isCallMsg = Boolean(msg.isCallLog || msg.text?.includes('📞') || msg.text?.includes('📹'));
              const isVideoCall = Boolean(msg.callType === 'video' || msg.text?.includes('📹'));
              const isMissed = Boolean(msg.text?.toLowerCase().includes('missed') || msg.callStatus === 'missed');
              const isDeclined = Boolean(msg.text?.toLowerCase().includes('declined') || msg.callStatus === 'rejected');

              return (
                <div key={msg.id} className="flex justify-center my-2.5 group relative">
                  <div className={`px-3.5 py-1.5 text-[11px] font-medium rounded-full border shadow-2xs flex items-center gap-2 transition-all ${
                    isCallMsg
                      ? isMissed || isDeclined
                        ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border-rose-200/80 dark:border-rose-900/60'
                        : 'bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-300 border-blue-200/80 dark:border-blue-800/80'
                      : 'bg-slate-200/70 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 border-slate-300/50 dark:border-slate-700/50'
                  }`}>
                    <span className="flex items-center gap-1.5">
                      <span>{msg.text}</span>
                      {msg.timestamp && (
                        <span className="text-[10px] opacity-60 ml-0.5">{formatTimestamp(msg.timestamp)}</span>
                      )}
                    </span>

                    {isCallMsg && !isGroup && otherUser && !isBlocked && (
                      <button
                        type="button"
                        onClick={() => onStartCall?.(isVideoCall ? 'video' : 'audio')}
                        className="font-bold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 border-l border-blue-200 dark:border-blue-800/80 pl-2 ml-1"
                        title="Call back"
                      >
                        {isVideoCall ? <VideoIcon className="w-3 h-3" /> : <Phone className="w-3 h-3" />}
                        <span>Call back</span>
                      </button>
                    )}

                    {/* Delete Call Log button (accessible to BOTH caller and recipient / both sides) */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteModal({
                          id: msg.id,
                          text: msg.text,
                          isCallLog: isCallMsg,
                          callId: msg.callId,
                          canDeleteForEveryone: true // Both caller and recipient can delete from both sides!
                        });
                      }}
                      className="opacity-70 hover:opacity-100 p-1 hover:bg-rose-100 dark:hover:bg-rose-900/50 rounded-full text-slate-400 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 transition-all ml-1 border-l border-slate-200/80 dark:border-slate-700/80 pl-1.5"
                      title={isCallMsg ? "Delete call log (both sides or for me)" : "Delete log"}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            }

            const isMe = msg.senderId === userProfile?.uid;
            const isGroupAdmin = isGroup && chat.adminUids?.includes(userProfile?.uid || '');
            const canDelete = isMe || isGroupAdmin;
            const hasReactions = msg.reactions && Object.keys(msg.reactions).length > 0;
            const senderProfile = isGroup ? chat.participantProfiles?.[msg.senderId] : null;

            const senderDisplayName = msg.senderName || senderProfile?.displayName || (isMe ? 'You' : 'Member');
            const senderAvatar = msg.senderPhoto || senderProfile?.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${msg.senderId}`;

            const readCount = (msg.readBy || []).filter(u => u !== msg.senderId).length;
            const isSelected = selectedMessageId === msg.id;

            const emojiInfo = getEmojiInfo(msg.text || '');
            const isPureEmoji = emojiInfo.isOnlyEmojis && !msg.mediaUrl;
            const isJumboEmoji = isPureEmoji && emojiInfo.count === 1;
            const isLargeEmoji = isPureEmoji && emojiInfo.count > 1 && emojiInfo.count <= 3;
            const isMediumEmoji = isPureEmoji && emojiInfo.count > 3 && emojiInfo.count <= 6;

            return (
              <div
                key={msg.id}
                className={`flex flex-col ${isMe ? 'items-end' : 'items-start'} group relative transition-all duration-150 my-1`}
              >
                <div className="flex items-end gap-1.5 max-w-[88%] sm:max-w-[75%] relative">
                  {!isMe && (
                    <EnlargeableAvatar
                      src={senderAvatar}
                      alt={senderDisplayName}
                      name={senderDisplayName}
                      uid={msg.senderId}
                      userProfile={isGroup ? (senderProfile || undefined) : otherUser}
                      sizeClass="w-8 h-8 rounded-xl"
                      className="shrink-0 mb-1"
                    />
                  )}

                  {/* Message Bubble Container */}
                  <div
                    onClick={() => setSelectedMessageId(isSelected ? null : msg.id)}
                    className={`relative ${
                      isJumboEmoji
                        ? 'p-2 sm:p-2.5'
                        : isLargeEmoji
                        ? 'p-2.5 sm:p-3'
                        : 'p-3.5'
                    } rounded-2xl text-xs md:text-sm leading-relaxed space-y-1.5 cursor-pointer transition-all ${
                      isSelected ? 'ring-2 ring-blue-500/90 dark:ring-blue-400/90 shadow-md scale-[1.01]' : 'shadow-2xs hover:shadow-xs'
                    } ${
                      isMe
                        ? 'bg-blue-600 text-white rounded-br-2px'
                        : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white border border-slate-200/80 dark:border-slate-700/80 rounded-bl-2px'
                    }`}
                  >
                    {/* Sender Name in Group Chat */}
                    {isGroup && !isMe && (
                      <span className="text-[10px] font-bold text-blue-500 dark:text-blue-400 block mb-0.5">
                        {senderDisplayName}
                      </span>
                    )}

                    {/* Image attachment */}
                    {msg.type === 'image' && msg.mediaUrl && (
                      <div className="space-y-1 my-1">
                        {failedImageIds[msg.id] ? (
                          <div className="p-3 rounded-xl bg-slate-100 dark:bg-slate-700/60 border border-slate-200 dark:border-slate-600 flex items-center gap-2 text-slate-500 text-xs">
                            <ImageOff className="w-4 h-4 text-slate-400" />
                            <span>Image unavailable</span>
                          </div>
                        ) : (
                          <div
                            className="relative group/img overflow-hidden rounded-xl max-w-xs cursor-pointer border border-slate-200/50 dark:border-slate-700/50 shadow-xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPreviewImage(msg.mediaUrl || null);
                              setLightboxZoom(1);
                            }}
                          >
                            <img
                              src={msg.mediaUrl}
                              alt="Attached Media"
                              onError={() => {
                                setFailedImageIds(prev => ({ ...prev, [msg.id]: true }));
                              }}
                              className="w-full max-h-72 object-cover rounded-xl hover:scale-102 transition-transform duration-200"
                            />
                            <div className="absolute inset-0 bg-black/30 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center gap-2 text-white">
                              <div className="p-2 bg-black/60 rounded-full backdrop-blur-xs">
                                <Maximize2 className="w-4 h-4" />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Video Attachment (supports up to 55MB) */}
                    {msg.type === 'video' && msg.mediaUrl && (
                      <div className="my-1">
                        <VideoPlayerMessage
                          mediaUrl={msg.mediaUrl}
                          thumbnailUrl={msg.mediaThumbnail}
                          duration={msg.mediaDuration}
                          mediaSize={msg.mediaSize || msg.fileSize}
                          filename={msg.filename}
                          onOpenFullscreen={(url) => setPreviewVideo(url)}
                        />
                      </div>
                    )}

                    {/* Audio Voice Note */}
                    {msg.type === 'audio' && msg.mediaUrl && (
                      <div className="my-1">
                        <AudioVoiceMessage
                          mediaUrl={msg.mediaUrl}
                          isMe={isMe}
                          isPlaying={playingAudioId === msg.id}
                          onTogglePlay={() => setPlayingAudioId(playingAudioId === msg.id ? null : msg.id)}
                        />
                      </div>
                    )}

                    {/* Document / File Attachment */}
                    {msg.type === 'file' && msg.mediaUrl && (
                      <div className="my-1">
                        <div className={`p-3 rounded-2xl flex items-center justify-between gap-3 max-w-xs transition-all border ${
                          isMe 
                            ? 'bg-blue-700/60 border-blue-400/40 text-white' 
                            : 'bg-slate-100 dark:bg-slate-700/70 border-slate-200 dark:border-slate-600 text-slate-900 dark:text-white'
                        }`}>
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <div className={`p-2.5 rounded-xl shrink-0 ${
                              isMe ? 'bg-white/20 text-white' : 'bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400'
                            }`}>
                              <FileText className="w-5 h-5" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="font-semibold text-xs truncate" title={msg.filename || 'Document'}>
                                {msg.filename || 'Document'}
                              </p>
                              {(msg.fileSize || msg.mediaSize) && (
                                <p className={`text-[10px] ${isMe ? 'text-blue-100' : 'text-slate-400'}`}>
                                  {(msg.fileSize || msg.mediaSize || 0) > 1024 * 1024 
                                    ? `${((msg.fileSize || msg.mediaSize || 0) / (1024 * 1024)).toFixed(1)} MB` 
                                    : `${Math.max(1, Math.round((msg.fileSize || msg.mediaSize || 0) / 1024))} KB`}
                                </p>
                              )}
                            </div>
                          </div>
                          {isChunkedMediaUrl(msg.mediaUrl) ? (
                            <button
                              type="button"
                              disabled={downloadingDocId === msg.id}
                              onClick={async (e) => {
                                e.stopPropagation();
                                setDownloadingDocId(msg.id);
                                try {
                                  await downloadVideoDataUrl(msg.mediaUrl!, msg.filename || `document-${Date.now()}`);
                                } finally {
                                  setDownloadingDocId(null);
                                }
                              }}
                              className={`p-2 rounded-xl shrink-0 transition-colors cursor-pointer disabled:opacity-60 ${
                                isMe 
                                  ? 'bg-white/20 hover:bg-white/30 text-white' 
                                  : 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs'
                              }`}
                              title="Download document"
                            >
                              {downloadingDocId === msg.id ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                              ) : (
                                <Download className="w-4 h-4" />
                              )}
                            </button>
                          ) : (
                            <a
                              href={
                                isServerMediaUrl(msg.mediaUrl)
                                  ? msg.mediaUrl.includes('?')
                                    ? `${msg.mediaUrl}&download=1`
                                    : `${msg.mediaUrl}?download=1`
                                  : msg.mediaUrl
                              }
                              download={msg.filename || `document-${Date.now()}`}
                              onClick={(e) => e.stopPropagation()}
                              className={`p-2 rounded-xl shrink-0 transition-colors cursor-pointer ${
                                isMe 
                                  ? 'bg-white/20 hover:bg-white/30 text-white' 
                                  : 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs'
                              }`}
                              title="Download document"
                            >
                              <Download className="w-4 h-4" />
                            </a>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Text / Emoji Message with Clickable Links and Link Preview Cards */}
                    {msg.text && (
                      <div className="space-y-2">
                        {isJumboEmoji ? (
                          <div className="text-5xl sm:text-6xl py-1 px-1 leading-none select-none tracking-normal animate-in zoom-in-75 duration-150">
                            {msg.text}
                          </div>
                        ) : isLargeEmoji ? (
                          <div className="text-3xl sm:text-4xl py-0.5 px-0.5 leading-snug select-none animate-in zoom-in-90 duration-150">
                            {msg.text}
                          </div>
                        ) : isMediumEmoji ? (
                          <div className="text-2xl sm:text-3xl py-0.5 px-0.5 leading-normal select-none">
                            {msg.text}
                          </div>
                        ) : (
                          <p className="whitespace-pre-wrap break-words">
                            {(() => {
                              const parts = msg.text.split(URL_REGEX);
                              const matches = msg.text.match(URL_REGEX) || [];
                              const rendered: React.ReactNode[] = [];
                              
                              let matchIdx = 0;
                              parts.forEach((part, i) => {
                                if (part) {
                                  rendered.push(<span key={`text-${i}`}>{part}</span>);
                                }
                                if (matchIdx < matches.length) {
                                  const matchedUrl = matches[matchIdx];
                                  const cleanUrl = normalizeUrl(matchedUrl);
                                  rendered.push(
                                    <a
                                      key={`link-${matchIdx}`}
                                      href={cleanUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                      }}
                                      className={`underline font-medium break-all cursor-pointer hover:opacity-80 transition-opacity ${
                                        isMe ? 'text-white font-semibold underline' : 'text-blue-600 dark:text-blue-400 font-semibold'
                                      }`}
                                      title={`Click to open ${cleanUrl}`}
                                    >
                                      {matchedUrl}
                                    </a>
                                  );
                                  matchIdx++;
                                }
                              });
                              return rendered;
                            })()}
                          </p>
                        )}

                        {/* Interactive Link Card for messages containing links */}
                        {!isPureEmoji && (() => {
                          const urls = extractUrlsFromText(msg.text);
                          if (urls.length === 0) return null;
                          const firstUrl = urls[0];
                          const domain = getDomainFromUrl(firstUrl);

                          return (
                            <a 
                              href={firstUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                e.stopPropagation();
                              }}
                              className={`p-2.5 rounded-2xl border text-xs flex items-center justify-between gap-2 transition-all cursor-pointer select-none no-underline block ${
                                isMe 
                                  ? 'bg-blue-700/70 hover:bg-blue-700 border-blue-400/40 text-white shadow-xs' 
                                  : 'bg-slate-50 hover:bg-slate-100 dark:bg-slate-800/90 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 shadow-xs'
                              }`}
                              title={`Click to open link: ${firstUrl}`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                  <div className={`p-2 rounded-xl shrink-0 ${isMe ? 'bg-blue-500/40 text-blue-100' : 'bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400'}`}>
                                    <Globe className="w-4 h-4" />
                                  </div>
                                  <div className="min-w-0 text-left flex-1">
                                    <span className="font-bold text-[11px] block truncate">
                                      {domain}
                                    </span>
                                    <span className={`text-[10px] truncate block ${isMe ? 'text-blue-200' : 'text-slate-400'}`}>
                                      {firstUrl}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                                  <span
                                    className={`px-2 py-1 rounded-lg text-[10px] font-semibold flex items-center gap-1 transition-colors ${
                                      isMe ? 'bg-white/20 hover:bg-white/30 text-white' : 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs'
                                    }`}
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                    <span>Open</span>
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      handleShareLink(firstUrl);
                                    }}
                                    className={`p-1.5 rounded-lg transition-colors ${
                                      isMe ? 'hover:bg-white/20 text-white' : 'hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-300'
                                    }`}
                                    title="Forward link to other chats"
                                  >
                                    <Share2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            </a>
                          );
                        })()}
                      </div>
                    )}

                    {/* Footer Time & Status */}
                    <div className={`flex items-center gap-1.5 justify-end text-[10px] ${isMe ? 'text-blue-100' : 'text-slate-400'}`}>
                      <span>{formatTimestamp(msg.timestamp)}</span>
                      {isMe && (
                        isGroup ? (
                          <span className="text-[9px] font-semibold opacity-90 flex items-center gap-0.5">
                            <CheckCheck className="w-3 h-3 text-blue-100" />
                            {readCount > 0 ? `Read by ${readCount}` : 'Sent'}
                          </span>
                        ) : (
                          <CheckCheck className="w-3 h-3 text-blue-100" />
                        )
                      )}
                    </div>

                    {/* Emoji Reactions display */}
                    {hasReactions && (
                      <div className={`absolute -bottom-3 ${isMe ? 'right-2' : 'left-2'} flex gap-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-1.5 py-0.5 rounded-full shadow-md text-[11px]`}>
                        {Object.entries(msg.reactions!).map(([uid, emoji]) => (
                          <span key={uid}>{emoji}</span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Actions Bar */}
                  <div className={`flex items-center gap-0.5 p-1 rounded-xl bg-white/90 dark:bg-slate-800/90 backdrop-blur-xs border border-slate-200/80 dark:border-slate-700/80 shadow-md transition-all ${
                    isSelected || showEmojiPicker === msg.id ? 'opacity-100 scale-100' : 'opacity-0 group-hover:opacity-100 scale-95 pointer-events-none group-hover:pointer-events-auto'
                  }`}>
                    {/* React Button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowEmojiPicker(showEmojiPicker === msg.id ? null : msg.id);
                      }}
                      className="p-1.5 text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                      title="Add reaction"
                    >
                      <Smile className="w-3.5 h-3.5" />
                    </button>

                    {/* Copy Text Button */}
                    {msg.text && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigator.clipboard.writeText(msg.text);
                          setCopiedMessageId(msg.id);
                          setTimeout(() => setCopiedMessageId(null), 1800);
                        }}
                        className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                        title="Copy text"
                      >
                        {copiedMessageId === msg.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    {/* Delete Button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteModal({
                          id: msg.id,
                          text: msg.text || (msg.type === 'image' ? 'Photo attachment' : msg.type === 'video' ? 'Video clip' : msg.type === 'audio' ? 'Voice note' : 'Message'),
                          isCallLog: false,
                          canDeleteForEveryone: canDelete
                        });
                      }}
                      className="p-1.5 text-slate-400 hover:text-rose-500 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                      title={canDelete ? "Delete message (everyone or for me)" : "Delete message (for me)"}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Emoji Picker Popup */}
                {showEmojiPicker === msg.id && (
                  <div className={`mt-1 z-20 flex gap-1.5 bg-white dark:bg-slate-800 p-1.5 rounded-2xl shadow-xl border border-slate-200 dark:border-slate-700 ${isMe ? 'self-end' : 'self-start'}`}>
                    {EMOJI_REACTIONS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => {
                          if (userProfile) {
                            toggleMessageReaction(chat.id, msg.id, userProfile.uid, emoji);
                          }
                          setShowEmojiPicker(null);
                        }}
                        className="p-1 text-sm hover:scale-125 transition-transform"
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Instant Outgoing Background Uploads (WhatsApp-style non-blocking video & file bubbles with live MB/s speed) */}
        {pendingUploads
          .filter((up) => !messages.some((m) => m.clientUploadId === up.tempId))
          .map((up) => {
            const totalMb = up.mediaSize ? (up.mediaSize / (1024 * 1024)).toFixed(1) : null;
            const speedLabel =
              up.speedBytesPerSec >= 1024 * 1024
                ? `${(up.speedBytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
                : up.speedBytesPerSec > 0
                  ? `${Math.round(up.speedBytesPerSec / 1024)} KB/s`
                  : '';

            return (
              <div key={up.tempId} className="flex flex-col items-end animate-in fade-in slide-in-from-bottom-1 duration-150">
                <div className="max-w-[85%] md:max-w-[70%] bg-blue-600 text-white rounded-2xl rounded-br-2px p-3.5 shadow-2xs space-y-2">
                  {up.type === 'video' ? (
                    <div className="relative rounded-2xl overflow-hidden w-64 sm:w-72 h-44 bg-slate-950 border border-white/15">
                      {up.mediaThumbnail ? (
                        <img
                          src={up.mediaThumbnail}
                          alt="Uploading video"
                          className="w-full h-full object-cover opacity-65"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-slate-900 text-slate-400">
                          <Film className="w-8 h-8 opacity-60" />
                        </div>
                      )}

                      {totalMb && (
                        <div className="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-[10px] font-semibold text-white">
                          {totalMb} MB
                        </div>
                      )}

                      {up.mediaDuration ? (
                        <div className="absolute bottom-2.5 left-2.5 px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-[10px] font-mono text-white">
                          {formatMediaDuration(up.mediaDuration)}
                        </div>
                      ) : null}

                      <div className="absolute inset-0 bg-black/45 flex flex-col items-center justify-center gap-2 p-3 text-center">
                        {up.status === 'error' ? (
                          <div className="flex flex-col items-center gap-2">
                            <span className="text-[11px] font-semibold text-rose-200 px-2">
                              {up.error || 'Upload interrupted'}
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => retryPendingUpload(up.tempId)}
                                className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer shadow-md"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>Retry</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => cancelPendingUpload(up.tempId)}
                                className="px-2.5 py-1.5 rounded-xl bg-white/15 hover:bg-rose-600 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                                <span>Cancel</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="px-4 py-2.5 bg-black/75 backdrop-blur-md rounded-2xl border border-white/15 flex flex-col items-center gap-1.5 min-w-[148px]">
                            <div className="flex items-center gap-2">
                              <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                              <span className="text-xs font-bold text-white">
                                Uploading {up.progress}%
                              </span>
                              <button
                                type="button"
                                onClick={() => cancelPendingUpload(up.tempId)}
                                className="p-1 rounded-full hover:bg-white/20 text-slate-300 hover:text-white transition-colors cursor-pointer"
                                title="Cancel upload"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-blue-400 transition-all duration-150 rounded-full"
                                style={{ width: `${Math.max(4, up.progress)}%` }}
                              />
                            </div>
                            {speedLabel && (
                              <span className="text-[10px] font-mono text-blue-200">
                                {speedLabel}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="p-3 rounded-2xl bg-blue-700/60 border border-blue-400/40 flex flex-col gap-2 w-64 sm:w-72">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div className="p-2 rounded-xl bg-white/20 text-white shrink-0">
                            {up.status === 'error' ? (
                              <AlertTriangle className="w-4 h-4 text-amber-300" />
                            ) : (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-xs truncate">
                              {up.filename || (up.type === 'image' ? 'Photo' : 'Document')}
                            </p>
                            <p className="text-[10px] text-blue-100">
                              {up.status === 'error'
                                ? 'Upload failed'
                                : `Uploading ${up.progress}%${speedLabel ? ` • ${speedLabel}` : ''}`}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {up.status === 'error' && (
                            <button
                              type="button"
                              onClick={() => retryPendingUpload(up.tempId)}
                              className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30 text-white cursor-pointer"
                              title="Retry upload"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => cancelPendingUpload(up.tempId)}
                            className="p-1.5 rounded-lg bg-white/15 hover:bg-rose-500/80 text-white cursor-pointer"
                            title="Cancel upload"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      {up.status === 'uploading' && (
                        <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-white transition-all duration-150 rounded-full"
                            style={{ width: `${Math.max(4, up.progress)}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {up.text && (
                    <p className="text-xs md:text-sm whitespace-pre-wrap break-words">
                      {up.text}
                    </p>
                  )}
                </div>
              </div>
            );
          })}

        {/* Typing Indicator */}
        {typingText && (
          <div className="flex items-center gap-2 text-xs text-slate-400 font-medium italic animate-pulse">
            <span className="w-2 h-2 rounded-full bg-blue-500" />
            <span>{typingText}</span>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Inline Media Error Banner (no blocking browser alert) */}
      {mediaError && (
        <div className="px-3.5 py-2.5 bg-rose-50 dark:bg-rose-950/60 border-t border-rose-200 dark:border-rose-900/60 flex items-center justify-between gap-2 text-xs text-rose-700 dark:text-rose-300 animate-in fade-in duration-150 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-500" />
            <span className="truncate font-medium">{mediaError}</span>
          </div>
          <button
            type="button"
            onClick={() => setMediaError(null)}
            className="p-1 rounded-lg hover:bg-rose-100 dark:hover:bg-rose-900/50 text-rose-500 shrink-0 cursor-pointer"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Selected Media Preview (Image or Video up to 55MB) before sending */}
      {(selectedImage || selectedVideo || isProcessingMedia) && (
        <div className="p-3 bg-slate-100 dark:bg-slate-800 border-t border-slate-200 dark:border-slate-700 flex flex-col gap-2 animate-in fade-in slide-in-from-bottom-2 duration-150 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {isProcessingMedia ? (
                <div className="w-12 h-12 rounded-xl bg-blue-100 dark:bg-blue-950/60 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              ) : selectedImage ? (
                <img src={selectedImage} alt="Selected attachment" className="w-12 h-12 rounded-xl object-cover ring-2 ring-blue-500/30 shrink-0" />
              ) : selectedVideo ? (
                <div className="w-12 h-12 rounded-xl bg-black relative flex items-center justify-center overflow-hidden shrink-0 ring-2 ring-blue-500/30">
                  {selectedVideo.thumbnailUrl ? (
                    <img src={selectedVideo.thumbnailUrl} alt="Video poster" className="w-full h-full object-cover" />
                  ) : (
                    <VideoIcon className="w-6 h-6 text-white" />
                  )}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                    <Play className="w-3.5 h-3.5 fill-white text-white" />
                  </div>
                </div>
              ) : null}

              <div className="min-w-0">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 block truncate">
                  {isProcessingMedia
                    ? mediaProcessingLabel
                    : selectedImage
                      ? 'Photo Attached'
                      : `Video Attached (${((selectedVideo?.size || 0) / (1024 * 1024)).toFixed(1)} MB)`}
                </span>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block truncate">
                  {isProcessingMedia
                    ? 'Preparing fast stream chunks...'
                    : selectedVideo && stagedPreUploadPct !== null && stagedPreUploadPct > 0
                      ? stagedPreUploadPct >= 100
                        ? 'Ready for instant 0s send — add optional caption & tap Send'
                        : `Pre-uploading in background (${stagedPreUploadPct}%) — tap Send anytime`
                      : 'Add optional text caption below and tap Send (up to 55MB)'}
                </span>
              </div>
            </div>

            {!isProcessingMedia && (
              <div className="flex items-center gap-1.5 shrink-0">
                {selectedVideo && (selectedVideo.file || selectedVideo.preparedSource?.chunks) && (
                  <button
                    type="button"
                    onClick={() => {
                      const sourceBlob =
                        selectedVideo.file ||
                        (selectedVideo.preparedSource?.chunks
                          ? new File(
                              selectedVideo.preparedSource.chunks as BlobPart[],
                              selectedVideo.filename || 'video.mp4',
                              { type: selectedVideo.mimeType || 'video/mp4' }
                            )
                          : null);
                      if (sourceBlob) {
                        setVideoToTrim({
                          file: sourceBlob,
                          filename: selectedVideo.filename || 'video.mp4'
                        });
                      }
                    }}
                    className="px-2.5 py-1.5 bg-blue-100 dark:bg-blue-950/60 hover:bg-blue-200 dark:hover:bg-blue-900/70 text-blue-700 dark:text-blue-300 rounded-xl text-xs font-semibold transition-colors shrink-0 flex items-center gap-1 cursor-pointer min-h-[36px]"
                    title="Trim video segment"
                  >
                    <Scissors className="w-3.5 h-3.5" />
                    <span>Trim</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    releasePreparedMediaSource(selectedVideo?.preparedSource);
                    setSelectedImage(null);
                    setSelectedVideo(null);
                  }}
                  className="px-2.5 py-1.5 bg-slate-200 dark:bg-slate-700 hover:bg-rose-100 dark:hover:bg-rose-950/60 text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 rounded-xl text-xs font-semibold transition-colors shrink-0 flex items-center gap-1 cursor-pointer min-h-[36px]"
                  title="Cancel attachment"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Cancel</span>
                </button>
              </div>
            )}
          </div>

          {isProcessingMedia && uploadProgressPercent !== null && (
            <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all duration-150 rounded-full"
                style={{ width: `${Math.max(4, uploadProgressPercent)}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Input Control Bar OR Blocked / Non-Friend Warning Bar */}
      {!isGroup && !isAcceptedFriend ? (
        <div className="p-4 bg-amber-50 dark:bg-slate-800/80 border-t border-amber-200 dark:border-slate-700 flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 rounded-xl shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-bold text-slate-900 dark:text-white">
                You are not currently friends with {otherUser?.displayName || `@${otherUser?.username || 'this user'}`}
              </p>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                Direct messaging on Connexa is restricted to accepted friends only.
              </p>
            </div>
          </div>

          {otherUser && userProfile && (
            <button
              type="button"
              disabled={friendRequestSent}
              onClick={async () => {
                try {
                  await sendFriendRequest(userProfile, otherUser);
                  setFriendRequestSent(true);
                } catch (err) {
                  console.error('Error sending friend request:', err);
                }
              }}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-emerald-600 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-md shadow-blue-600/20 transition-all shrink-0 cursor-pointer"
            >
              {friendRequestSent ? <Check className="w-3.5 h-3.5" /> : <UserPlus className="w-3.5 h-3.5" />}
              <span>{friendRequestSent ? 'Friend Request Sent' : 'Add Friend'}</span>
            </button>
          )}
        </div>
      ) : isBlocked ? (
        <div className="p-4 bg-rose-50 dark:bg-rose-950/40 border-t border-rose-200 dark:border-rose-900/60 flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-rose-100 dark:bg-rose-900/50 text-rose-600 dark:text-rose-400 rounded-xl shrink-0">
              <UserX className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-bold text-rose-900 dark:text-rose-200">
                You have blocked @{otherUser?.username || 'this user'}
              </p>
              <p className="text-[11px] text-rose-700 dark:text-rose-300">
                You can receive their incoming messages, but you cannot reply or send messages until you unblock them.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleToggleBlock}
            className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-md shadow-rose-600/20 transition-all shrink-0"
          >
            <Unlock className="w-3.5 h-3.5" />
            <span>Unblock @{otherUser?.username || 'User'}</span>
          </button>
        </div>
      ) : (
        <div className="p-2 sm:p-3 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 relative w-full shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          
          {/* Emoji Picker Popup (anchored to container so it never overflows screen bounds) */}
          {showInputEmojiPicker && (
            <EmojiPickerPopup
              onSelectEmoji={handleSelectEmoji}
              onSendEmoji={handleQuickSendEmoji}
              onClose={() => setShowInputEmojiPicker(false)}
            />
          )}

          {/* Media Attach Menu Popover */}
          {showAttachMenu && (
            <div className="absolute right-3 sm:right-auto sm:left-14 bottom-full mb-2 bg-white dark:bg-slate-800 rounded-2xl shadow-xl border border-slate-200 dark:border-slate-700 p-2 flex gap-2 z-30 animate-in fade-in slide-in-from-bottom-2 duration-150">
              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(false);
                  imageInputRef.current?.click();
                }}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors text-[11px] font-semibold"
              >
                <div className="p-2.5 bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400 rounded-xl">
                  <ImageIcon className="w-5 h-5" />
                </div>
                <span>Photo</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(false);
                  videoInputRef.current?.click();
                }}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors text-[11px] font-semibold"
              >
                <div className="p-2.5 bg-purple-100 dark:bg-purple-950 text-purple-600 dark:text-purple-400 rounded-xl">
                  <Film className="w-5 h-5" />
                </div>
                <span>Video</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(false);
                  documentInputRef.current?.click();
                }}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors text-[11px] font-semibold"
              >
                <div className="p-2.5 bg-amber-100 dark:bg-amber-950 text-amber-600 dark:text-amber-400 rounded-xl">
                  <FileText className="w-5 h-5" />
                </div>
                <span>Document</span>
              </button>

              <button
                type="button"
                onClick={async () => {
                  setShowAttachMenu(false);
                  const perm = await requestCameraPermission();
                  if (!perm.granted) {
                    setMediaError(perm.error || 'Camera permission required.');
                    return;
                  }
                  cameraInputRef.current?.click();
                }}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors text-[11px] font-semibold"
              >
                <div className="p-2.5 bg-emerald-100 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400 rounded-xl">
                  <Camera className="w-5 h-5" />
                </div>
                <span>Camera</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(false);
                  setLinkToShare(null);
                  setShowShareLinkModal(true);
                }}
                className="flex flex-col items-center gap-1.5 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors text-[11px] font-semibold"
              >
                <div className="p-2.5 bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400 rounded-xl">
                  <LinkIcon className="w-5 h-5" />
                </div>
                <span>Link</span>
              </button>
            </div>
          )}

          <form onSubmit={handleSendMessage} onPaste={handlePaste} className="flex items-center gap-1.5 sm:gap-2 w-full max-w-full">
            
            {/* Hidden File inputs */}
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              onChange={handleImageSelect}
              className="hidden"
            />
            <input
              ref={videoInputRef}
              type="file"
              accept="video/*"
              onChange={handleVideoSelect}
              className="hidden"
            />
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*,video/*"
              capture="environment"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  if (isSupportedVideoFile(file, file.name)) processAndSetVideoFile(file);
                  else processAndSetImageFile(file);
                }
              }}
              className="hidden"
            />
            <input
              ref={documentInputRef}
              type="file"
              onChange={handleDocumentSelect}
              className="hidden"
            />

            {/* Unified WhatsApp-Style Capsule (Emoji + Input + Attachment) */}
            <div className="flex-1 min-w-0 flex items-center bg-slate-100 dark:bg-slate-800/90 rounded-2xl border border-transparent dark:border-slate-700/80 px-1.5 sm:px-2.5 transition-all focus-within:ring-2 focus-within:ring-blue-500/30">
              
              {/* Emoji Picker Toggle Button inside input */}
              <button
                type="button"
                onClick={() => {
                  setShowInputEmojiPicker(!showInputEmojiPicker);
                  setShowAttachMenu(false);
                }}
                className={`p-1.5 sm:p-2 rounded-xl transition-colors shrink-0 cursor-pointer ${
                  showInputEmojiPicker
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-slate-400 hover:text-blue-600 dark:hover:text-blue-400'
                }`}
                title="Insert emoji message"
              >
                <Smile className="w-5 h-5" />
              </button>

              {/* Text input - min-w-0 guarantees proper flexbox shrinking on all mobile viewports */}
              <input
                ref={textInputRef}
                type="text"
                value={inputText}
                onChange={handleInputChange}
                placeholder={isGroup ? `Message ${title}...` : `Message ${title}...`}
                className="flex-1 min-w-0 py-2 sm:py-2.5 px-1.5 sm:px-2 bg-transparent border-none text-xs md:text-sm focus:outline-hidden text-slate-900 dark:text-white placeholder:text-slate-400"
              />

              {/* Media Attachment Toggle inside input */}
              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(!showAttachMenu);
                  setShowInputEmojiPicker(false);
                }}
                disabled={isProcessingMedia}
                className={`p-1.5 sm:p-2 rounded-xl transition-colors disabled:opacity-50 shrink-0 cursor-pointer ${
                  showAttachMenu
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-slate-400 hover:text-blue-600 dark:hover:text-blue-400'
                }`}
                title="Attach photo or video"
              >
                <ImageIcon className="w-5 h-5" />
              </button>
            </div>

            {/* Voice Note Button */}
            {!isRecording ? (
              <button
                type="button"
                onClick={startRecording}
                className="p-2 sm:p-2.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
                title="Record Voice Note"
              >
                <Mic className="w-5 h-5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={stopRecording}
                className="px-2.5 py-1.5 bg-rose-600 text-white rounded-xl text-xs font-semibold flex items-center gap-1 animate-pulse shrink-0 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>{recordingTime}s</span>
              </button>
            )}

            {/* Send button - Always prominently visible and never pushed offscreen */}
            <button
              type="submit"
              disabled={(!inputText.trim() && !selectedImage && !selectedVideo) || isProcessingMedia}
              className={`w-9 h-9 sm:w-10 sm:h-10 rounded-2xl flex items-center justify-center shrink-0 transition-all cursor-pointer ${
                inputText.trim() || selectedImage || selectedVideo
                  ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-md shadow-blue-600/25 active:scale-95'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-400 opacity-50 cursor-not-allowed shadow-none'
              }`}
              title="Send Message"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}

      {/* Interactive Fullscreen Image Lightbox Modal */}
      {previewImage && (
        <div
          onClick={() => { setPreviewImage(null); setLightboxZoom(1); }}
          className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col justify-between p-4 sm:p-6 animate-in fade-in duration-150 cursor-default select-none"
        >
          {/* Controls Header */}
          <div className="flex items-center justify-between z-10 w-full max-w-5xl mx-auto bg-slate-900/80 backdrop-blur-md p-3 rounded-2xl border border-white/10 text-white shadow-2xl">
            <div className="flex items-center gap-2">
              <ImageIcon className="w-4 h-4 text-blue-400" />
              <span className="text-xs font-medium text-slate-200">Shared Image Viewer</span>
            </div>
            <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => setLightboxZoom(z => Math.max(0.5, z - 0.25))}
                className="p-2 text-slate-300 hover:text-white rounded-xl hover:bg-white/10 transition-colors"
                title="Zoom Out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono text-slate-400 min-w-[40px] text-center">
                {Math.round(lightboxZoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setLightboxZoom(z => Math.min(3, z + 0.25))}
                className="p-2 text-slate-300 hover:text-white rounded-xl hover:bg-white/10 transition-colors"
                title="Zoom In"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => downloadImageDataUrl(previewImage, `connexa-shared-image-${Date.now()}.jpg`)}
                className="p-2 text-blue-400 hover:text-blue-300 rounded-xl hover:bg-white/10 transition-colors flex items-center gap-1.5 text-xs font-semibold"
                title="Download Image"
              >
                <Download className="w-4 h-4" />
                <span className="hidden sm:inline">Download</span>
              </button>
              <button
                type="button"
                onClick={() => { setPreviewImage(null); setLightboxZoom(1); }}
                className="p-2 text-slate-400 hover:text-rose-400 rounded-xl hover:bg-white/10 transition-colors ml-2"
                title="Close (Esc)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Center Image Canvas */}
          <div
            className="flex-1 flex items-center justify-center overflow-auto p-4 my-2"
            onClick={() => { setPreviewImage(null); setLightboxZoom(1); }}
          >
            <img
              src={previewImage}
              alt="Fullscreen Preview"
              style={{ transform: `scale(${lightboxZoom})` }}
              onClick={(e) => e.stopPropagation()}
              className="max-w-full max-h-[82vh] rounded-2xl object-contain shadow-2xl transition-transform duration-200 cursor-zoom-in"
              onDoubleClick={() => setLightboxZoom(z => z === 1 ? 1.75 : 1)}
            />
          </div>

          {/* Footer Instructions */}
          <div className="text-center text-slate-400 text-[11px] font-medium">
            Click background or press Esc to close • Double-click image to zoom
          </div>
        </div>
      )}

      {/* Fullscreen Video Modal */}
      {previewVideo && (
        <div
          onClick={() => setPreviewVideo(null)}
          className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col justify-between p-4 sm:p-6 animate-in fade-in duration-150"
        >
          <div className="flex items-center justify-between z-10 w-full max-w-5xl mx-auto bg-slate-900/80 backdrop-blur-md p-3 rounded-2xl border border-white/10 text-white shadow-2xl">
            <div className="flex items-center gap-2">
              <VideoIcon className="w-4 h-4 text-purple-400" />
              <span className="text-xs font-medium text-slate-200">Video Player</span>
            </div>
            <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => downloadVideoDataUrl(previewVideo, `connexa-video-${Date.now()}.mp4`)}
                className="p-2 text-blue-400 hover:text-blue-300 rounded-xl hover:bg-white/10 transition-colors flex items-center gap-1.5 text-xs font-semibold"
              >
                <Download className="w-4 h-4" />
                <span className="hidden sm:inline">Download</span>
              </button>
              <button
                type="button"
                onClick={() => setPreviewVideo(null)}
                className="p-2 text-slate-400 hover:text-rose-400 rounded-xl hover:bg-white/10 transition-colors ml-2"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div className="flex-1 flex items-center justify-center p-4 my-2" onClick={(e) => e.stopPropagation()}>
            <video
              src={previewVideo}
              controls
              autoPlay
              playsInline
              className="max-w-full max-h-[80vh] rounded-2xl shadow-2xl object-contain bg-black"
            />
          </div>

          <div className="text-center text-slate-400 text-[11px]">
            Click background or press Esc to close
          </div>
        </div>
      )}

      {/* Group Info Modal */}
      {showGroupInfoModal && isGroup && userProfile && (
        <GroupInfoModal
          chat={chat}
          currentUserProfile={userProfile}
          friends={friends}
          onClose={() => setShowGroupInfoModal(false)}
          onGroupLeft={onGroupLeft}
        />
      )}

      {/* Share Media across friends/groups modal */}
      {showShareMediaModal && userProfile && (
        <ShareMediaModal
          currentUser={userProfile}
          friends={friends}
          chats={chats}
          onClose={() => setShowShareMediaModal(false)}
        />
      )}

      {/* Block User Confirmation Modal */}
      {showBlockConfirmModal && otherUser && (
        <div 
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowBlockConfirmModal(false);
            }
          }}
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
        >
          <div 
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-800 rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-700 space-y-4 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center gap-3">
              <div className="p-3 bg-rose-100 dark:bg-rose-950/60 rounded-2xl text-rose-600 dark:text-rose-400">
                <UserX className="w-6 h-6" />
              </div>
              <div>
                <h3 className="font-bold text-base text-slate-900 dark:text-white">Block @{otherUser.username}?</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Stored locally on your device
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 rounded-2xl border border-amber-200/60 dark:border-amber-900/40 text-xs text-amber-800 dark:text-amber-300 space-y-1">
              <p className="font-semibold">What happens when you block:</p>
              <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                <li>You will still receive incoming messages from them.</li>
                <li>You cannot send any messages to them until unblocked.</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowBlockConfirmModal(false)}
                className="px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmBlock}
                className="px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white shadow-md shadow-rose-600/20 transition-all cursor-pointer"
              >
                Block User
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Message / Call Log Confirmation Modal */}
      {confirmDeleteModal && (
        <div 
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeleting) {
              setConfirmDeleteModal(null);
            }
          }}
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
        >
          <div 
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-800 rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-700 space-y-4 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center gap-3">
              <div className="p-3 bg-rose-100 dark:bg-rose-950/60 rounded-2xl text-rose-600 dark:text-rose-400 shrink-0">
                {confirmDeleteModal.isCallLog ? <Phone className="w-6 h-6" /> : <Trash2 className="w-6 h-6" />}
              </div>
              <div>
                <h3 className="font-bold text-base text-slate-900 dark:text-white">
                  {confirmDeleteModal.isCallLog ? 'Delete Call Log?' : 'Delete Message?'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {confirmDeleteModal.isCallLog
                    ? 'Delete this call log from both sides (everyone) or only for yourself.'
                    : 'Choose how you want to delete this message.'}
                </p>
              </div>
            </div>

            {confirmDeleteModal.text && (
              <div className="p-3 bg-slate-100 dark:bg-slate-700/50 rounded-xl text-xs text-slate-700 dark:text-slate-300 italic truncate border border-slate-200/60 dark:border-slate-600/60">
                "{confirmDeleteModal.text}"
              </div>
            )}

            <div className="flex flex-col gap-2 pt-2">
              {confirmDeleteModal.canDeleteForEveryone && (
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={handleDeleteForEveryone}
                  className="w-full px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white shadow-md shadow-rose-600/20 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>
                    {isDeleting 
                      ? 'Deleting...' 
                      : confirmDeleteModal.isCallLog 
                        ? 'Delete for Everyone (Both Sides)' 
                        : 'Delete for Everyone'}
                  </span>
                </button>
              )}

              <button
                type="button"
                disabled={isDeleting}
                onClick={handleDeleteForMe}
                className="w-full px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>Delete for Me Only</span>
              </button>

              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setConfirmDeleteModal(null)}
                className="w-full px-4 py-2.5 min-h-[44px] text-xs font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 transition-colors flex items-center justify-center cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clear All Call Logs Confirmation Modal */}
      {showClearCallLogsModal && (
        <div 
          onClick={(e) => {
            if (e.target === e.currentTarget && !isClearingCallLogs) {
              setShowClearCallLogsModal(false);
            }
          }}
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
        >
          <div 
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-800 rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-700 space-y-4 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center gap-3">
              <div className="p-3 bg-rose-100 dark:bg-rose-950/60 rounded-2xl text-rose-600 dark:text-rose-400 shrink-0">
                <Phone className="w-6 h-6" />
              </div>
              <div>
                <h3 className="font-bold text-base text-slate-900 dark:text-white">Clear All Call Logs?</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Delete all voice and video call records in this chat.
                </p>
              </div>
            </div>

            <div className="p-3 bg-slate-50 dark:bg-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 space-y-1">
              <p>You can clear call history for both sides (everyone in chat) or only on your device.</p>
            </div>

            <div className="flex flex-col gap-2 pt-2">
              <button
                type="button"
                disabled={isClearingCallLogs}
                onClick={() => handleClearCallLogs('both')}
                className="w-full px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white shadow-md shadow-rose-600/20 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>{isClearingCallLogs ? 'Clearing...' : 'Clear for Both Sides (Everyone)'}</span>
              </button>

              <button
                type="button"
                disabled={isClearingCallLogs}
                onClick={() => handleClearCallLogs('me')}
                className="w-full px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>Clear for Me Only</span>
              </button>

              <button
                type="button"
                disabled={isClearingCallLogs}
                onClick={() => setShowClearCallLogsModal(false)}
                className="w-full px-4 py-2.5 min-h-[44px] text-xs font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 transition-colors flex items-center justify-center cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Video Trimmer Modal (auto-opens for >55MB videos or manual Trim action) */}
      {videoToTrim && (
        <VideoTrimModal
          file={videoToTrim.file}
          filename={videoToTrim.filename}
          onClose={() => setVideoToTrim(null)}
          onTrimComplete={(trimmedFile) => {
            setVideoToTrim(null);
            processAndSetVideoFile(trimmedFile);
          }}
        />
      )}

      {/* Share Link Modal */}
      {showShareLinkModal && userProfile && (
        <ShareLinkModal
          currentUser={userProfile}
          friends={friends}
          chats={chats}
          initialPayload={linkToShare || undefined}
          onClose={() => {
            setShowShareLinkModal(false);
            setLinkToShare(null);
          }}
          onSuccess={() => {
            setShowShareLinkModal(false);
            setLinkToShare(null);
          }}
        />
      )}
    </div>
  );
};
