import {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  addDoc,
  serverTimestamp,
  deleteDoc,
  increment,
  arrayUnion,
  arrayRemove,
  getDocs,
  limit,
  writeBatch
} from 'firebase/firestore';
import { db } from '../firebase';
import { ChatRoom, ChatMessage, UserProfile } from '../types';
import { getFriendshipId, checkIsFriend } from './friendService';
import { getUserProfile, saveLocalRegisteredAccount } from './userService';
import { dispatchBackgroundPushNotification } from './notificationService';
import {
  uploadLargeMedia,
  isChunkedMediaUrl,
  isServerMediaUrl,
  INLINE_DATA_URL_MAX_CHARS,
  PreparedMediaSource,
  UploadProgressStats
} from './mediaStorageService';
import {
  ensureFirestoreWriteAllowed,
  handleCaughtFirestoreWriteError,
  isQuotaExceededError,
  markFirestoreWriteQuotaExhausted
} from '../utils/firestoreQuotaGuard';
import {
  getRelayUserOverride,
  mergeChatsWithRelay,
  mergeMessagesWithRelay,
  relayDeleteMessage,
  relayMarkChatRead,
  relaySendMessage,
  relaySetTyping,
  relayToggleReaction,
  relayUpsertChat,
  subscribeRelayChatMessages,
  subscribeRelayUserState
} from './relayClient';

// State-gated typing tracker so keystrokes never write redundantly
const typingStateMap = new Map<string, { isTyping: boolean; idleTimer?: ReturnType<typeof setTimeout> }>();

export const getOrCreateChat = async (uid1: string, uid2: string): Promise<string> => {
  if (!uid1 || !uid2 || uid1 === uid2) {
    throw new Error('Invalid chat participants.');
  }

  const areFriends = await checkIsFriend(uid1, uid2);
  if (!areFriends) {
    throw new Error('You can only message users who are currently in your friends list.');
  }

  const chatId = getFriendshipId(uid1, uid2);
  const chatRef = doc(db, 'chats', chatId);
  const chatSnap = await getDoc(chatRef);

  if (!chatSnap.exists()) {
    const participants = [uid1, uid2].sort();
    const canWriteFs = await ensureFirestoreWriteAllowed({ silent: true });

    if (canWriteFs) {
      const newChat: ChatRoom = {
        id: chatId,
        participants,
        isGroup: false,
        lastMessage: '',
        lastMessageSenderId: '',
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp(),
        unreadCounts: {
          [uid1]: 0,
          [uid2]: 0
        },
        typing: {
          [uid1]: false,
          [uid2]: false
        }
      };
      try {
        await setDoc(chatRef, newChat);
        return chatId;
      } catch (err) {
        if (isQuotaExceededError(err)) {
          markFirestoreWriteQuotaExhausted();
        } else {
          handleCaughtFirestoreWriteError(err);
        }
      }
    }

    await relayUpsertChat({
      id: chatId,
      participants,
      isGroup: false,
      lastMessage: '',
      lastMessageSenderId: '',
      unreadCounts: { [uid1]: 0, [uid2]: 0 },
      typing: { [uid1]: false, [uid2]: false }
    });
  }

  return chatId;
};

export const createGroupChat = async (
  groupName: string,
  groupAvatar: string,
  creatorProfile: UserProfile,
  initialMemberUids: string[]
): Promise<string> => {
  const chatsRef = collection(db, 'chats');
  const newChatDocRef = doc(chatsRef);
  const chatId = newChatDocRef.id;

  const allMembers = Array.from(new Set([creatorProfile.uid, ...initialMemberUids]));

  const initialUnreadCounts: { [uid: string]: number } = {};
  const initialTyping: { [uid: string]: boolean } = {};

  allMembers.forEach((uid) => {
    initialUnreadCounts[uid] = uid === creatorProfile.uid ? 0 : 1;
    initialTyping[uid] = false;
  });

  const avatarUrl =
    groupAvatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(groupName)}`;
  const creationText = `🎉 ${creatorProfile.displayName} created group "${groupName}"`;

  let wroteToFirestore = false;
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      const newGroupChat: ChatRoom = {
        id: chatId,
        isGroup: true,
        groupName,
        groupAvatar: avatarUrl,
        participants: allMembers,
        adminUids: [creatorProfile.uid],
        createdBy: creatorProfile.uid,
        lastMessage: creationText,
        lastMessageSenderId: creatorProfile.uid,
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp(),
        unreadCounts: initialUnreadCounts,
        typing: initialTyping
      };

      await setDoc(newChatDocRef, newGroupChat);

      const messagesRef = collection(db, 'chats', chatId, 'messages');
      await addDoc(messagesRef, {
        chatId,
        senderId: creatorProfile.uid,
        senderName: creatorProfile.displayName,
        text: creationText,
        type: 'system',
        timestamp: serverTimestamp(),
        readBy: [creatorProfile.uid]
      });
      wroteToFirestore = true;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  if (!wroteToFirestore) {
    const ok = await relayUpsertChat({
      id: chatId,
      isGroup: true,
      groupName,
      groupAvatar: avatarUrl,
      participants: allMembers,
      adminUids: [creatorProfile.uid],
      createdBy: creatorProfile.uid,
      lastMessage: creationText,
      lastMessageSenderId: creatorProfile.uid,
      unreadCounts: initialUnreadCounts,
      typing: initialTyping,
      systemMessage: {
        senderId: creatorProfile.uid,
        senderName: creatorProfile.displayName,
        text: creationText,
        type: 'system',
        readBy: [creatorProfile.uid]
      }
    });
    if (!ok) {
      throw new Error('Could not create group chat. Please check your connection.');
    }
  }

  const invitedRecipients = allMembers.filter((uid) => uid !== creatorProfile.uid);
  if (invitedRecipients.length > 0) {
    dispatchBackgroundPushNotification({
      recipientUids: invitedRecipients,
      title: `🎉 ${groupName}`,
      body: `${creatorProfile.displayName} added you to group "${groupName}"`,
      icon: avatarUrl,
      data: {
        chatId,
        type: 'group_created',
        senderId: creatorProfile.uid
      }
    }).catch((e) => console.warn('Group creation push dispatch warning:', e));
  }

  return chatId;
};

export const addMembersToGroup = async (
  chatId: string,
  adderProfile: UserProfile,
  newMembers: UserProfile[]
): Promise<void> => {
  const chatRef = doc(db, 'chats', chatId);
  const newUids = newMembers.map((m) => m.uid);
  const addedNames = newMembers.map((m) => m.displayName).join(', ');
  const summaryText = `👥 ${adderProfile.displayName} added ${addedNames}`;
  const sysText = `👥 ${adderProfile.displayName} added ${addedNames} to the group`;

  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    const unreadUpdates: { [key: string]: any } = {};
    const typingUpdates: { [key: string]: any } = {};

    newUids.forEach((uid) => {
      unreadUpdates[`unreadCounts.${uid}`] = 1;
      typingUpdates[`typing.${uid}`] = false;
    });

    try {
      await updateDoc(chatRef, {
        participants: arrayUnion(...newUids),
        lastMessage: summaryText,
        lastMessageSenderId: adderProfile.uid,
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp(),
        ...unreadUpdates,
        ...typingUpdates
      });

      const messagesRef = collection(db, 'chats', chatId, 'messages');
      await addDoc(messagesRef, {
        chatId,
        senderId: adderProfile.uid,
        senderName: adderProfile.displayName,
        text: sysText,
        type: 'system',
        timestamp: serverTimestamp(),
        readBy: [adderProfile.uid]
      });
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  const unreadPatch: Record<string, number> = {};
  newUids.forEach((u) => {
    unreadPatch[u] = 1;
  });
  await relayUpsertChat({
    id: chatId,
    addParticipants: newUids,
    lastMessage: summaryText,
    lastMessageSenderId: adderProfile.uid,
    unreadCounts: unreadPatch,
    systemMessage: {
      senderId: adderProfile.uid,
      senderName: adderProfile.displayName,
      text: sysText,
      type: 'system',
      readBy: [adderProfile.uid]
    }
  });
};

export const leaveGroup = async (
  chatId: string,
  userProfile: UserProfile
): Promise<void> => {
  const chatRef = doc(db, 'chats', chatId);
  const leaveText = `🚪 ${userProfile.displayName} left the group`;

  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await updateDoc(chatRef, {
        participants: arrayRemove(userProfile.uid),
        adminUids: arrayRemove(userProfile.uid),
        lastMessage: leaveText,
        lastMessageSenderId: userProfile.uid,
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp()
      });

      const messagesRef = collection(db, 'chats', chatId, 'messages');
      await addDoc(messagesRef, {
        chatId,
        senderId: userProfile.uid,
        senderName: userProfile.displayName,
        text: leaveText,
        type: 'system',
        timestamp: serverTimestamp(),
        readBy: []
      });
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  await relayUpsertChat({
    id: chatId,
    removeParticipants: [userProfile.uid],
    removeAdmins: [userProfile.uid],
    lastMessage: leaveText,
    lastMessageSenderId: userProfile.uid,
    systemMessage: {
      senderId: userProfile.uid,
      senderName: userProfile.displayName,
      text: leaveText,
      type: 'system',
      readBy: []
    }
  });
};

export const updateGroupDetails = async (
  chatId: string,
  updaterProfile: UserProfile,
  groupName: string,
  groupAvatar: string
): Promise<void> => {
  const chatRef = doc(db, 'chats', chatId);
  const updateText = `✏️ ${updaterProfile.displayName} updated group info`;

  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await updateDoc(chatRef, {
        groupName,
        groupAvatar,
        lastMessage: updateText,
        updatedAt: serverTimestamp()
      });

      const messagesRef = collection(db, 'chats', chatId, 'messages');
      await addDoc(messagesRef, {
        chatId,
        senderId: updaterProfile.uid,
        senderName: updaterProfile.displayName,
        text: updateText,
        type: 'system',
        timestamp: serverTimestamp(),
        readBy: [updaterProfile.uid]
      });
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  await relayUpsertChat({
    id: chatId,
    groupName,
    groupAvatar,
    lastMessage: updateText,
    lastMessageSenderId: updaterProfile.uid,
    systemMessage: {
      senderId: updaterProfile.uid,
      senderName: updaterProfile.displayName,
      text: updateText,
      type: 'system',
      readBy: [updaterProfile.uid]
    }
  });
};

export const subscribeToUserChats = (
  currentUid: string,
  callback: (chats: ChatRoom[]) => void
) => {
  const q = query(
    collection(db, 'chats'),
    where('participants', 'array-contains', currentUid)
  );

  const userListeners: { [uid: string]: () => void } = {};
  const userProfilesCache: { [uid: string]: UserProfile } = {};
  let latestFirestoreChats: ChatRoom[] = [];
  let disposed = false;

  const getMergedProfile = (uid: string): UserProfile | undefined => {
    const base = userProfilesCache[uid];
    const override = getRelayUserOverride(uid);
    if (!base && !override) return undefined;
    return { ...(base || ({} as UserProfile)), ...(override || {}), uid } as UserProfile;
  };

  const emitPopulatedChats = () => {
    if (disposed) return;
    const mergedChats = mergeChatsWithRelay(latestFirestoreChats, currentUid);
    const populatedChats = mergedChats.map((chat) => {
      if (!chat.isGroup) {
        const otherUid = chat.participants.find((u) => u !== currentUid);
        const otherUser = otherUid ? getMergedProfile(otherUid) : undefined;
        return {
          ...chat,
          otherUser
        };
      } else {
        const profiles: { [uid: string]: UserProfile } = {};
        chat.participants.forEach((uid) => {
          const prof = getMergedProfile(uid);
          if (prof) {
            profiles[uid] = prof;
          }
        });
        return {
          ...chat,
          participantProfiles: profiles
        };
      }
    });
    callback(populatedChats);
  };

  const syncParticipantListeners = async () => {
    if (disposed) return;
    const mergedChats = mergeChatsWithRelay(latestFirestoreChats, currentUid);
    const neededUids = new Set<string>();
    mergedChats.forEach((chat) => {
      chat.participants.forEach((pUid) => {
        if (pUid !== currentUid) {
          neededUids.add(pUid);
        }
      });
    });

    neededUids.forEach((uid) => {
      if (!userListeners[uid]) {
        userListeners[uid] = onSnapshot(
          doc(db, 'users', uid),
          (userSnap) => {
            if (userSnap.exists()) {
              const prof = userSnap.data() as UserProfile;
              userProfilesCache[uid] = prof;
              saveLocalRegisteredAccount(prof);
            }
            emitPopulatedChats();
          },
          (err) => {
            console.warn(`User profile snapshot listener warning for ${uid}:`, err);
          }
        );
      }
    });

    Object.keys(userListeners).forEach((uid) => {
      if (!neededUids.has(uid)) {
        userListeners[uid]();
        delete userListeners[uid];
        delete userProfilesCache[uid];
      }
    });

    await Promise.all(
      Array.from(neededUids).map(async (uid) => {
        if (!userProfilesCache[uid]) {
          const p = await getUserProfile(uid);
          if (p) userProfilesCache[uid] = p;
        }
      })
    );

    emitPopulatedChats();
  };

  const unsubChats = onSnapshot(
    q,
    async (snapshot) => {
      latestFirestoreChats = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as ChatRoom);
      await syncParticipantListeners();
    },
    (err) => {
      console.warn('Error listening to user chats:', err);
      void syncParticipantListeners();
    }
  );

  const unsubRelay = subscribeRelayUserState(currentUid, () => {
    void syncParticipantListeners();
  });

  return () => {
    disposed = true;
    unsubChats();
    unsubRelay();
    Object.values(userListeners).forEach((unsub) => unsub());
  };
};

export const subscribeToMessages = (
  chatId: string,
  callback: (messages: ChatMessage[]) => void
) => {
  const messagesRef = collection(db, 'chats', chatId, 'messages');
  const q = query(messagesRef, orderBy('timestamp', 'asc'));

  let latestFirestoreMessages: ChatMessage[] = [];

  const emitMerged = () => {
    callback(mergeMessagesWithRelay(chatId, latestFirestoreMessages));
  };

  const unsubFirestore = onSnapshot(
    q,
    (snapshot) => {
      const messages: ChatMessage[] = [];
      snapshot.forEach((docSnap) => {
        messages.push({ id: docSnap.id, ...docSnap.data() } as ChatMessage);
      });
      latestFirestoreMessages = messages;
      emitMerged();
    },
    (err) => {
      console.warn('Error listening to chat messages:', err);
      emitMerged();
    }
  );

  const unsubRelay = subscribeRelayChatMessages(chatId, emitMerged);

  return () => {
    unsubFirestore();
    unsubRelay();
  };
};

export const sendMessage = async (
  chatId: string,
  senderId: string,
  text: string,
  type: 'text' | 'image' | 'video' | 'audio' | 'file' = 'text',
  mediaUrl?: string,
  senderProfile?: UserProfile,
  extraMedia?: {
    mediaPreparedSource?: PreparedMediaSource;
    mediaBlob?: Blob | File;
    mediaThumbnail?: string;
    mediaDuration?: number;
    mediaSize?: number;
    filename?: string;
    fileType?: string;
    clientUploadId?: string;
    participants?: string[];
    signal?: AbortSignal;
    onUploadProgress?: (percent: number, stats?: UploadProgressStats) => void;
  }
): Promise<void> => {
  let finalMediaUrl = mediaUrl;
  const needsChunkedUpload =
    Boolean(extraMedia?.mediaPreparedSource) ||
    Boolean(extraMedia?.mediaBlob) ||
    Boolean(
      finalMediaUrl &&
        !isChunkedMediaUrl(finalMediaUrl) &&
        !isServerMediaUrl(finalMediaUrl) &&
        (finalMediaUrl.startsWith('blob:') ||
          (finalMediaUrl.startsWith('data:') && finalMediaUrl.length > INLINE_DATA_URL_MAX_CHARS))
    );

  if (needsChunkedUpload) {
    finalMediaUrl = await uploadLargeMedia({
      preparedSource: extraMedia?.mediaPreparedSource,
      blob: extraMedia?.mediaBlob,
      dataUrl: finalMediaUrl,
      mimeType: extraMedia?.fileType || (type === 'video' ? 'video/mp4' : undefined),
      filename: extraMedia?.filename,
      uploaderId: senderId,
      signal: extraMedia?.signal,
      onProgress: extraMedia?.onUploadProgress
    });
  }

  let previewText = text;
  if (type === 'image') previewText = text.trim() ? `📷 ${text.trim()}` : '📷 Photo';
  if (type === 'video') previewText = text.trim() ? `🎥 ${text.trim()}` : '🎥 Video';
  if (type === 'audio') previewText = '🎤 Voice Note';
  if (type === 'file') {
    previewText = text.trim()
      ? `📄 ${extraMedia?.filename || 'Document'}: ${text.trim()}`
      : `📄 ${extraMedia?.filename || 'Document'}`;
  }

  const baseMessageFields = {
    chatId,
    senderId,
    senderName: senderProfile?.displayName || 'User',
    senderPhoto: senderProfile?.photoURL || '',
    text,
    type,
    ...(finalMediaUrl ? { mediaUrl: finalMediaUrl } : {}),
    ...(extraMedia?.mediaThumbnail ? { mediaThumbnail: extraMedia.mediaThumbnail } : {}),
    ...(extraMedia?.mediaDuration ? { mediaDuration: extraMedia.mediaDuration } : {}),
    ...(extraMedia?.mediaSize ? { mediaSize: extraMedia.mediaSize, fileSize: extraMedia.mediaSize } : {}),
    ...(extraMedia?.filename ? { filename: extraMedia.filename } : {}),
    ...(extraMedia?.fileType ? { fileType: extraMedia.fileType } : {}),
    ...(extraMedia?.clientUploadId ? { clientUploadId: extraMedia.clientUploadId } : {}),
    readBy: [senderId],
    reactions: {}
  };

  const canWriteFs = await ensureFirestoreWriteAllowed({ silent: true });
  if (canWriteFs) {
    const messagesRef = collection(db, 'chats', chatId, 'messages');
    const chatRef = doc(db, 'chats', chatId);
    try {
      const [, chatSnap] = await Promise.all([
        addDoc(messagesRef, {
          ...baseMessageFields,
          timestamp: serverTimestamp()
        }),
        getDoc(chatRef)
      ]);
      if (chatSnap.exists()) {
        const chatData = chatSnap.data() as ChatRoom;
        const recipients = chatData.participants.filter((p) => p !== senderId);

        const unreadUpdates: { [key: string]: any } = {};
        recipients.forEach((rUid) => {
          unreadUpdates[`unreadCounts.${rUid}`] = increment(1);
        });

        await updateDoc(chatRef, {
          lastMessage: previewText,
          lastMessageSenderId: senderId,
          lastMessageTime: serverTimestamp(),
          updatedAt: serverTimestamp(),
          ...unreadUpdates
        });

        if (recipients.length > 0) {
          const senderDisplayName = senderProfile?.displayName || 'Someone';
          const notificationTitle = chatData.isGroup
            ? `💬 ${chatData.groupName || 'Group Chat'}`
            : senderDisplayName;
          const notificationBody = chatData.isGroup
            ? `${senderDisplayName}: ${previewText}`
            : previewText;

          dispatchBackgroundPushNotification({
            recipientUids: recipients,
            title: notificationTitle,
            body: notificationBody,
            icon: senderProfile?.photoURL || chatData.groupAvatar,
            data: {
              chatId,
              type: 'message',
              senderId,
              senderName: senderDisplayName
            }
          }).catch((e) => console.warn('Background push notification dispatch warning:', e));
        }
      }
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  // Real-time Server Relay delivery when Firestore daily free-tier write quota is exhausted
  const relayRes = await relaySendMessage(chatId, {
    ...baseMessageFields,
    previewText,
    participants: extraMedia?.participants
  });

  if (relayRes.recipients.length > 0) {
    const senderDisplayName = senderProfile?.displayName || 'Someone';
    const isGroup = Boolean(relayRes.chat?.isGroup);
    const notificationTitle = isGroup
      ? `💬 ${relayRes.chat?.groupName || 'Group Chat'}`
      : senderDisplayName;
    const notificationBody = isGroup ? `${senderDisplayName}: ${previewText}` : previewText;

    dispatchBackgroundPushNotification({
      recipientUids: relayRes.recipients,
      title: notificationTitle,
      body: notificationBody,
      icon: senderProfile?.photoURL || relayRes.chat?.groupAvatar,
      data: {
        chatId,
        type: 'message',
        senderId,
        senderName: senderDisplayName
      }
    }).catch((e) => console.warn('Relay push notification dispatch warning:', e));
  }
};

export const markChatAsRead = async (
  chatId: string,
  currentUid: string,
  currentUnreadCount?: number
): Promise<void> => {
  if (!chatId || !currentUid) return;

  if (!(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayMarkChatRead(chatId, currentUid);
    return;
  }

  try {
    const chatRef = doc(db, 'chats', chatId);
    if (currentUnreadCount === undefined || currentUnreadCount > 0) {
      await updateDoc(chatRef, {
        [`unreadCounts.${currentUid}`]: 0
      });
    }

    const messagesRef = collection(db, 'chats', chatId, 'messages');
    const q = query(messagesRef, orderBy('timestamp', 'desc'), limit(20));
    const snap = await getDocs(q);

    const batch = writeBatch(db);
    let dirtyCount = 0;
    snap.forEach((docSnap) => {
      const data = docSnap.data() as ChatMessage;
      if (data.readBy && !data.readBy.includes(currentUid)) {
        batch.update(docSnap.ref, {
          readBy: arrayUnion(currentUid)
        });
        dirtyCount++;
      }
    });

    if (dirtyCount > 0) {
      await batch.commit();
    }
    void relayMarkChatRead(chatId, currentUid);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayMarkChatRead(chatId, currentUid);
    } else {
      console.warn('Error marking messages as read:', err);
    }
  }
};

export const setTypingIndicator = async (
  chatId: string,
  userId: string,
  isTyping: boolean
): Promise<void> => {
  if (!chatId || !userId) return;
  const key = `${chatId}::${userId}`;
  const current = typingStateMap.get(key) || { isTyping: false };

  if (current.idleTimer) {
    clearTimeout(current.idleTimer);
    current.idleTimer = undefined;
  }

  if (isTyping) {
    current.idleTimer = setTimeout(() => {
      void setTypingIndicator(chatId, userId, false);
    }, 3500);
    typingStateMap.set(key, current);

    if (current.isTyping) return;
    current.isTyping = true;
  } else {
    if (!current.isTyping) {
      typingStateMap.delete(key);
      return;
    }
    current.isTyping = false;
    typingStateMap.delete(key);
  }

  if (!(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relaySetTyping(chatId, userId, isTyping);
    return;
  }

  try {
    const chatRef = doc(db, 'chats', chatId);
    await updateDoc(chatRef, {
      [`typing.${userId}`]: isTyping
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relaySetTyping(chatId, userId, isTyping);
    }
  }
};

export const toggleMessageReaction = async (
  chatId: string,
  messageId: string,
  userId: string,
  emoji: string
): Promise<void> => {
  if (messageId.startsWith('relay_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    let baseReactions: Record<string, string> | undefined;
    if (!messageId.startsWith('relay_')) {
      try {
        const snap = await getDoc(doc(db, 'chats', chatId, 'messages', messageId));
        if (snap.exists()) {
          baseReactions = (snap.data() as ChatMessage).reactions || {};
        }
      } catch {
        // ignore
      }
    }
    await relayToggleReaction(chatId, messageId, userId, emoji, baseReactions);
    return;
  }

  const msgRef = doc(db, 'chats', chatId, 'messages', messageId);
  const msgSnap = await getDoc(msgRef);
  if (msgSnap.exists()) {
    const data = msgSnap.data() as ChatMessage;
    const currentReactions = data.reactions || {};
    const newReactions = { ...currentReactions };

    if (newReactions[userId] === emoji) {
      delete newReactions[userId];
    } else {
      newReactions[userId] = emoji;
    }

    try {
      await updateDoc(msgRef, { reactions: newReactions });
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
        await relayToggleReaction(chatId, messageId, userId, emoji, currentReactions);
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  } else {
    await relayToggleReaction(chatId, messageId, userId, emoji);
  }
};

export const refreshChatLastMessage = async (chatId: string): Promise<void> => {
  if (!(await ensureFirestoreWriteAllowed({ silent: true }))) return;
  try {
    const messagesRef = collection(db, 'chats', chatId, 'messages');
    const q = query(messagesRef, orderBy('timestamp', 'desc'), limit(1));
    const snap = await getDocs(q);

    const chatRef = doc(db, 'chats', chatId);
    if (!snap.empty) {
      const lastMsg = snap.docs[0].data() as ChatMessage;
      let previewText = lastMsg.text || 'Attachment';
      if (lastMsg.type === 'image') previewText = '📷 Photo';
      if (lastMsg.type === 'video') previewText = '🎥 Video';
      if (lastMsg.type === 'audio') previewText = '🎤 Voice Note';

      await updateDoc(chatRef, {
        lastMessage: previewText,
        lastMessageSenderId: lastMsg.senderId,
        lastMessageTime: lastMsg.timestamp || serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    } else {
      await updateDoc(chatRef, {
        lastMessage: '',
        lastMessageSenderId: '',
        updatedAt: serverTimestamp()
      });
    }
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
    } else {
      console.warn('Error updating last message after delete:', err);
    }
  }
};

export const deleteMessageForEveryone = async (
  chatId: string,
  messageId: string,
  callId?: string
): Promise<void> => {
  if (messageId.startsWith('relay_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayDeleteMessage(chatId, messageId, 'everyone');
    return;
  }

  const msgRef = doc(db, 'chats', chatId, 'messages', messageId);
  try {
    await deleteDoc(msgRef);

    if (callId) {
      try {
        await deleteDoc(doc(db, 'calls', callId));
      } catch {
        // Non-blocking cleanup
      }
    }

    await refreshChatLastMessage(chatId);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayDeleteMessage(chatId, messageId, 'everyone');
    } else {
      handleCaughtFirestoreWriteError(err);
    }
  }
};

export const deleteMessageForMe = async (
  chatId: string,
  messageId: string,
  currentUid: string,
  chatParticipants: string[] = []
): Promise<void> => {
  if (messageId.startsWith('relay_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayDeleteMessage(chatId, messageId, 'me', currentUid);
    return;
  }

  const msgRef = doc(db, 'chats', chatId, 'messages', messageId);
  const snap = await getDoc(msgRef);
  if (!snap.exists()) {
    await relayDeleteMessage(chatId, messageId, 'me', currentUid);
    return;
  }

  const data = snap.data() as ChatMessage;
  const currentDeletedFor = data.deletedFor || [];
  const updatedDeletedFor = Array.from(new Set([...currentDeletedFor, currentUid]));

  const allDeleted =
    chatParticipants.length > 0 && chatParticipants.every((p) => updatedDeletedFor.includes(p));
  try {
    if (allDeleted) {
      await deleteDoc(msgRef);
      if (data.callId) {
        try {
          await deleteDoc(doc(db, 'calls', data.callId));
        } catch {
          // ignore
        }
      }
      await refreshChatLastMessage(chatId);
      return;
    }

    await updateDoc(msgRef, {
      deletedFor: arrayUnion(currentUid)
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayDeleteMessage(chatId, messageId, 'me', currentUid);
    } else {
      handleCaughtFirestoreWriteError(err);
    }
  }
};

export const clearAllCallLogsInChat = async (
  chatId: string,
  currentUid: string,
  mode: 'both' | 'me',
  chatParticipants: string[] = []
): Promise<number> => {
  const messagesRef = collection(db, 'chats', chatId, 'messages');
  const snap = await getDocs(messagesRef);
  let count = 0;

  const canWriteFs = await ensureFirestoreWriteAllowed({ silent: true });

  for (const docSnap of snap.docs) {
    const data = docSnap.data() as ChatMessage;
    const isCallMsg =
      data.isCallLog ||
      (data.type === 'system' && (data.text?.includes('📞') || data.text?.includes('📹')));
    if (!isCallMsg) continue;
    count++;

    if (!canWriteFs) {
      await relayDeleteMessage(
        chatId,
        docSnap.id,
        mode === 'both' ? 'everyone' : 'me',
        currentUid
      );
      continue;
    }

    try {
      if (mode === 'both') {
        await deleteDoc(docSnap.ref);
        if (data.callId) {
          try {
            await deleteDoc(doc(db, 'calls', data.callId));
          } catch {
            // ignore
          }
        }
      } else {
        const currentDeletedFor = data.deletedFor || [];
        const updatedDeletedFor = Array.from(new Set([...currentDeletedFor, currentUid]));
        const allDeleted =
          chatParticipants.length > 0 &&
          chatParticipants.every((p) => updatedDeletedFor.includes(p));
        if (allDeleted) {
          await deleteDoc(docSnap.ref);
        } else {
          await updateDoc(docSnap.ref, {
            deletedFor: arrayUnion(currentUid)
          });
        }
      }
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
        await relayDeleteMessage(
          chatId,
          docSnap.id,
          mode === 'both' ? 'everyone' : 'me',
          currentUid
        );
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  if (canWriteFs) {
    await refreshChatLastMessage(chatId);
  }
  return count;
};

export const deleteMessage = async (chatId: string, messageId: string): Promise<void> => {
  await deleteMessageForEveryone(chatId, messageId);
};
