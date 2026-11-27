// Connexa Production-Grade HD Audio & Video Calling Service
import {
  collection,
  doc,
  setDoc,
  updateDoc,
  addDoc,
  onSnapshot,
  serverTimestamp,
  query,
  where
} from 'firebase/firestore';
import { db } from '../firebase';
import { CallSession, CallType, CallStatus, UserProfile } from '../types';
import { dispatchBackgroundPushNotification } from './notificationService';
import {
  ensureFirestoreWriteAllowed,
  handleCaughtFirestoreWriteError,
  isQuotaExceededError,
  markFirestoreWriteQuotaExhausted
} from '../utils/firestoreQuotaGuard';
import {
  relayAddIceCandidate,
  relayCreateCall,
  relayPatchCall,
  relaySendMessage,
  subscribeRelayCallSession,
  subscribeRelayIceCandidates,
  subscribeRelayIncomingCalls
} from './relayClient';

export const RTC_ICE_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: [
        'stun:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turns:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ],
  iceCandidatePoolSize: 10,
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require'
};

let cachedDynamicIceConfig: RTCConfiguration | null = null;

export const fetchServerIceConfiguration = async (): Promise<RTCConfiguration> => {
  if (cachedDynamicIceConfig) return cachedDynamicIceConfig;

  try {
    const res = await fetch('/api/ice-servers', { cache: 'force-cache' });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        cachedDynamicIceConfig = data;
        return data;
      }
    }
  } catch (err) {
    console.warn('Failed to load server ICE configuration, using resilient built-in fallback:', err);
  }

  return RTC_ICE_CONFIG;
};

// 1. Initiate a Call (Audio or Video)
export const initiateCall = async ({
  chatId,
  type,
  callerProfile,
  recipientProfile
}: {
  chatId: string;
  type: CallType;
  callerProfile: UserProfile;
  recipientProfile: UserProfile;
}): Promise<string> => {
  const baseCallFields = {
    chatId,
    type,
    callerUid: callerProfile.uid,
    callerName: callerProfile.displayName || callerProfile.username,
    callerAvatar:
      callerProfile.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${callerProfile.uid}`,
    recipientUid: recipientProfile.uid,
    recipientName: recipientProfile.displayName || recipientProfile.username,
    recipientAvatar:
      recipientProfile.photoURL ||
      `https://api.dicebear.com/7.x/bottts/svg?seed=${recipientProfile.uid}`,
    status: 'ringing' as CallStatus
  };

  let callId = '';
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    const callsCol = collection(db, 'calls');
    const callDocRef = doc(callsCol);
    try {
      await setDoc(callDocRef, {
        ...baseCallFields,
        createdAt: serverTimestamp()
      });
      callId = callDocRef.id;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  if (!callId) {
    callId = await relayCreateCall({
      ...baseCallFields,
      id: `relay_call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now()
    });
  }

  dispatchBackgroundPushNotification({
    recipientUids: [recipientProfile.uid],
    title: type === 'video' ? '📹 Incoming Video Call' : '📞 Incoming Voice Call',
    body: `${callerProfile.displayName} is calling you on Connexa...`,
    icon: callerProfile.photoURL,
    data: {
      type: 'incoming_call',
      callId,
      chatId,
      callerUid: callerProfile.uid,
      callerName: callerProfile.displayName,
      callType: type
    }
  }).catch((err) => console.warn('Could not dispatch call push notification:', err));

  return callId;
};

// 2. Set Call Offer SDP
export const setCallOffer = async (
  callId: string,
  offer: RTCSessionDescriptionInit
): Promise<void> => {
  const offerPayload = {
    type: offer.type as 'offer',
    sdp: offer.sdp || ''
  };
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayPatchCall(callId, { offer: offerPayload });
    return;
  }

  try {
    await updateDoc(doc(db, 'calls', callId), { offer: offerPayload });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayPatchCall(callId, { offer: offerPayload });
    } else {
      handleCaughtFirestoreWriteError(err);
    }
  }
};

// 3. Set Call Answer SDP & Mark Connected
export const answerCallSession = async (
  callId: string,
  answer: RTCSessionDescriptionInit
): Promise<void> => {
  const answerPayload = {
    type: answer.type as 'answer',
    sdp: answer.sdp || ''
  };
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayPatchCall(callId, {
      status: 'connected',
      answer: answerPayload,
      connectedAt: Date.now()
    });
    return;
  }

  try {
    await updateDoc(doc(db, 'calls', callId), {
      status: 'connected',
      answer: answerPayload,
      connectedAt: serverTimestamp()
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayPatchCall(callId, {
        status: 'connected',
        answer: answerPayload,
        connectedAt: Date.now()
      });
    } else {
      handleCaughtFirestoreWriteError(err);
    }
  }
};

// 4. Reject Call (By Recipient)
export const rejectCallSession = async (callId: string): Promise<void> => {
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayPatchCall(callId, { status: 'rejected', endedAt: Date.now() });
    return;
  }
  try {
    await updateDoc(doc(db, 'calls', callId), {
      status: 'rejected',
      endedAt: serverTimestamp()
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayPatchCall(callId, { status: 'rejected', endedAt: Date.now() });
    }
  }
};

// 5. End Active Call (By Either Party)
export const endCallSession = async (
  callId: string,
  durationSeconds: number = 0
): Promise<void> => {
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayPatchCall(callId, { status: 'ended', endedAt: Date.now(), durationSeconds });
    return;
  }
  try {
    await updateDoc(doc(db, 'calls', callId), {
      status: 'ended',
      endedAt: serverTimestamp(),
      durationSeconds
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayPatchCall(callId, { status: 'ended', endedAt: Date.now(), durationSeconds });
    }
  }
};

// 6. Mark Call Missed
export const markCallMissed = async (callId: string): Promise<void> => {
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayPatchCall(callId, { status: 'missed', endedAt: Date.now() });
    return;
  }
  try {
    await updateDoc(doc(db, 'calls', callId), {
      status: 'missed',
      endedAt: serverTimestamp()
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayPatchCall(callId, { status: 'missed', endedAt: Date.now() });
    }
  }
};

// 7. Subscribe to a Single Call Session
export const subscribeToCallSession = (
  callId: string,
  onUpdate: (session: CallSession | null) => void
) => {
  if (callId.startsWith('relay_call_')) {
    return subscribeRelayCallSession(callId, onUpdate);
  }

  const callDocRef = doc(db, 'calls', callId);
  const unsubFs = onSnapshot(
    callDocRef,
    (docSnap) => {
      if (docSnap.exists()) {
        onUpdate({ id: docSnap.id, ...docSnap.data() } as CallSession);
      } else {
        onUpdate(null);
      }
    },
    (err) => {
      console.warn('Error listening to call session:', err);
    }
  );
  const unsubRelay = subscribeRelayCallSession(callId, (s) => {
    if (s) onUpdate(s);
  });

  return () => {
    unsubFs();
    unsubRelay();
  };
};

// 8. Subscribe to Incoming Calls (Ringing status for current user)
export const subscribeToIncomingCalls = (
  currentUserUid: string,
  onIncomingCall: (session: CallSession) => void
) => {
  const callsCol = collection(db, 'calls');
  const q = query(
    callsCol,
    where('recipientUid', '==', currentUserUid),
    where('status', '==', 'ringing')
  );

  const seenCallIds = new Set<string>();
  const emitOnce = (session: CallSession) => {
    const key = `${session.id}_${session.status}`;
    if (seenCallIds.has(key)) return;
    seenCallIds.add(key);
    onIncomingCall(session);
  };

  const unsubFs = onSnapshot(
    q,
    (snapshot) => {
      const now = Date.now();
      snapshot.docChanges().forEach((change) => {
        if (change.type === 'added' || change.type === 'modified') {
          const data = change.doc.data();
          let createdAtMillis = now;
          if (data.createdAt) {
            createdAtMillis = data.createdAt.toMillis
              ? data.createdAt.toMillis()
              : data.createdAt.seconds
                ? data.createdAt.seconds * 1000
                : data.createdAt;
          }
          if (now - createdAtMillis < 75000) {
            emitOnce({ id: change.doc.id, ...data } as CallSession);
          }
        }
      });
    },
    (err) => {
      console.warn('Error listening for incoming calls:', err);
    }
  );

  const unsubRelay = subscribeRelayIncomingCalls(currentUserUid, (session) => {
    if (Date.now() - Number(session.createdAt || 0) < 75000) {
      emitOnce(session);
    }
  });

  return () => {
    unsubFs();
    unsubRelay();
  };
};

// 9. ICE Candidates Exchange
export const addIceCandidate = async (
  callId: string,
  candidate: RTCIceCandidate,
  role: 'caller' | 'recipient'
): Promise<void> => {
  const json = candidate.toJSON();
  if (callId.startsWith('relay_call_') || !(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayAddIceCandidate(callId, role, json);
    return;
  }
  try {
    const candidateCol = collection(db, 'calls', callId, `${role}Candidates`);
    await addDoc(candidateCol, json);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      markFirestoreWriteQuotaExhausted();
      await relayAddIceCandidate(callId, role, json);
    } else {
      console.warn(`Could not add ${role} ICE candidate:`, err);
    }
  }
};

export const subscribeToIceCandidates = (
  callId: string,
  remoteRole: 'caller' | 'recipient',
  onCandidate: (candidate: RTCIceCandidateInit) => void
) => {
  if (callId.startsWith('relay_call_')) {
    return subscribeRelayIceCandidates(callId, remoteRole, onCandidate);
  }

  const candidateCol = collection(db, 'calls', callId, `${remoteRole}Candidates`);
  const unsubFs = onSnapshot(
    candidateCol,
    (snapshot) => {
      snapshot.docChanges().forEach((change) => {
        if (change.type === 'added') {
          const candidateData = change.doc.data() as RTCIceCandidateInit;
          onCandidate(candidateData);
        }
      });
    },
    (err) => {
      console.warn(`Error listening to ${remoteRole} candidates:`, err);
    }
  );
  const unsubRelay = subscribeRelayIceCandidates(callId, remoteRole, onCandidate);

  return () => {
    unsubFs();
    unsubRelay();
  };
};

// 10. Record Call in Chat Log (WhatsApp Style System Message)
export const logCallInChat = async (
  chatId: string,
  call: CallSession,
  status: CallStatus,
  durationSeconds: number = 0
): Promise<void> => {
  const isVideo = call.type === 'video';
  const icon = isVideo ? '📹' : '📞';
  const typeLabel = isVideo ? 'Video call' : 'Voice call';

  let text = '';
  if (status === 'ended') {
    if (durationSeconds > 0) {
      const mins = Math.floor(durationSeconds / 60);
      const secs = durationSeconds % 60;
      const durFormatted = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
      text = `${icon} ${typeLabel} • ${durFormatted}`;
    } else {
      text = `${icon} ${typeLabel} ended`;
    }
  } else if (status === 'rejected') {
    text = `${icon} Declined ${typeLabel.toLowerCase()}`;
  } else if (status === 'missed') {
    text = `${icon} Missed ${typeLabel.toLowerCase()}`;
  }

  if (!text) return;

  const baseCallLogMsg = {
    chatId,
    senderId: call.callerUid,
    senderName: call.callerName,
    text,
    type: 'system',
    isCallLog: true,
    callId: call.id,
    callType: call.type,
    callStatus: status,
    callDuration: durationSeconds,
    readBy: [call.callerUid, call.recipientUid],
    deletedFor: []
  };

  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      const messagesRef = collection(db, 'chats', chatId, 'messages');
      await addDoc(messagesRef, {
        ...baseCallLogMsg,
        timestamp: serverTimestamp()
      });

      const chatRef = doc(db, 'chats', chatId);
      await updateDoc(chatRef, {
        lastMessage: text,
        lastMessageSenderId: call.callerUid,
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        console.warn('Could not log call event to chat room:', err);
        return;
      }
    }
  }

  try {
    await relaySendMessage(chatId, {
      ...baseCallLogMsg,
      previewText: text,
      participants: [call.callerUid, call.recipientUid]
    });
  } catch {
    // non-fatal
  }
};
