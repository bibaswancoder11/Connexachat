import { ChatMessage, ChatRoom, FriendRelation, FriendRequest, CallSession, UserProfile } from '../types';
import { resolveExpressApiBaseUrl } from '../utils/firestoreQuotaGuard';

export interface RelayMessagePatch {
  reactions?: Record<string, string>;
  deletedFor?: string[];
  deletedForEveryone?: boolean;
  readByAdd?: string[];
}

interface RelayClientState {
  chats: Map<string, Partial<ChatRoom> & { id: string }>;
  messagesByChat: Map<string, Map<string, ChatMessage>>;
  patchesByChat: Map<string, Map<string, RelayMessagePatch>>;
  typingByChat: Map<string, Record<string, boolean>>;
  friendRequests: Map<string, FriendRequest & { deleted?: boolean }>;
  friends: Map<string, FriendRelation & { deleted?: boolean }>;
  users: Map<string, Partial<UserProfile> & { uid: string }>;
  calls: Map<string, CallSession>;
}

const state: RelayClientState = {
  chats: new Map(),
  messagesByChat: new Map(),
  patchesByChat: new Map(),
  typingByChat: new Map(),
  friendRequests: new Map(),
  friends: new Map(),
  users: new Map(),
  calls: new Map()
};

const userStateListeners = new Set<() => void>();
const chatMessageListeners = new Map<string, Set<() => void>>();
const callListeners = new Map<string, Set<(session: CallSession | null) => void>>();
const incomingCallListeners = new Set<(session: CallSession) => void>();
const iceCandidateListeners = new Map<string, Set<(candidate: RTCIceCandidateInit) => void>>();

let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let bootstrappedUid: string | null = null;
let bootstrapPromise: Promise<void> | null = null;

function notifyUserStateListeners() {
  userStateListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore
    }
  });
}

function notifyChatMessageListeners(chatId: string) {
  const subs = chatMessageListeners.get(chatId);
  if (!subs) return;
  subs.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore
    }
  });
}

export function toMillis(ts: any): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const parsed = Number(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function relayFetch(path: string, init?: RequestInit): Promise<any | null> {
  const base = await resolveExpressApiBaseUrl();
  if (base === null) return null;
  const resp = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(init?.headers || {})
    }
  });
  if (!resp.ok) {
    throw new Error(`Relay HTTP ${resp.status}`);
  }
  return resp.json();
}

function handleRelayEvent(evt: { type: string; payload?: any }) {
  const { type, payload } = evt;
  if (!type || type === 'connected') return;

  if (type === 'chat:updated' && payload?.chat?.id) {
    const prev = state.chats.get(payload.chat.id) || { id: payload.chat.id };
    state.chats.set(payload.chat.id, { ...prev, ...payload.chat });
    notifyUserStateListeners();
    return;
  }

  if (type === 'typing:updated' && payload?.chatId && payload?.userId) {
    const prev = state.typingByChat.get(payload.chatId) || {};
    state.typingByChat.set(payload.chatId, {
      ...prev,
      [payload.userId]: Boolean(payload.isTyping)
    });
    notifyUserStateListeners();
    return;
  }

  if (type === 'message:upserted' && payload?.chatId && payload?.message?.id) {
    let chatMap = state.messagesByChat.get(payload.chatId);
    if (!chatMap) {
      chatMap = new Map();
      state.messagesByChat.set(payload.chatId, chatMap);
    }
    chatMap.set(payload.message.id, payload.message);
    notifyChatMessageListeners(payload.chatId);
    return;
  }

  if (type === 'message:patched' && payload?.chatId && payload?.messageId) {
    if (payload.patch?.deletedForEveryone) {
      state.messagesByChat.get(payload.chatId)?.delete(payload.messageId);
    }
    let patchMap = state.patchesByChat.get(payload.chatId);
    if (!patchMap) {
      patchMap = new Map();
      state.patchesByChat.set(payload.chatId, patchMap);
    }
    const prevPatch = patchMap.get(payload.messageId) || {};
    patchMap.set(payload.messageId, { ...prevPatch, ...(payload.patch || {}) });
    notifyChatMessageListeners(payload.chatId);
    return;
  }

  if (type === 'friends:updated') {
    if (payload?.request?.id) {
      state.friendRequests.set(payload.request.id, payload.request);
    }
    if (payload?.deletedRequestId) {
      state.friendRequests.set(payload.deletedRequestId, {
        id: payload.deletedRequestId,
        deleted: true
      } as any);
    }
    if (payload?.friendship?.id) {
      state.friends.set(payload.friendship.id, payload.friendship);
    }
    if (payload?.deletedFriendshipId) {
      state.friends.set(payload.deletedFriendshipId, {
        id: payload.deletedFriendshipId,
        deleted: true
      } as any);
    }
    notifyUserStateListeners();
    return;
  }

  if (type === 'user:updated' && payload?.uid && payload?.profile) {
    const prev = state.users.get(payload.uid) || { uid: payload.uid };
    state.users.set(payload.uid, { ...prev, ...payload.profile });
    notifyUserStateListeners();
    return;
  }

  if (type === 'call:updated' && payload?.session?.id) {
    const session = payload.session as CallSession;
    state.calls.set(session.id, session);
    const callSubs = callListeners.get(session.id);
    if (callSubs) {
      callSubs.forEach((cb) => cb(session));
    }
    if (session.status === 'ringing') {
      incomingCallListeners.forEach((cb) => cb(session));
    }
    return;
  }

  if (type === 'call:candidate' && payload?.callId && payload?.role && payload?.candidate) {
    const key = `${payload.callId}::${payload.role}`;
    const subs = iceCandidateListeners.get(key);
    if (subs) {
      subs.forEach((cb) => cb(payload.candidate));
    }
  }
}

async function ensureEventStreamConnected() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (eventSource && eventSource.readyState !== EventSource.CLOSED) return;

  const base = await resolveExpressApiBaseUrl();
  if (base === null) return;

  try {
    const es = new EventSource(`${base}/api/relay/stream`);
    eventSource = es;

    es.onmessage = (e) => {
      try {
        const parsed = JSON.parse(e.data);
        handleRelayEvent(parsed);
      } catch {
        // ignore malformed frames
      }
    };

    es.onerror = () => {
      try {
        es.close();
      } catch {
        // ignore
      }
      if (eventSource === es) {
        eventSource = null;
      }
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          void ensureEventStreamConnected();
          if (bootstrappedUid) {
            void refreshRelayBootstrap(bootstrappedUid);
          }
        }, 3000);
      }
    };
  } catch {
    // ignore SSE init failure
  }
}

export async function refreshRelayBootstrap(uid: string): Promise<void> {
  if (!uid) return;
  try {
    const data = await relayFetch(`/api/relay/bootstrap?uid=${encodeURIComponent(uid)}`);
    if (!data) return;

    if (data.chats && typeof data.chats === 'object') {
      for (const [cId, chat] of Object.entries(data.chats) as [string, any][]) {
        const prev = state.chats.get(cId) || { id: cId };
        state.chats.set(cId, { ...prev, ...chat });
      }
    }
    if (data.friendRequests && typeof data.friendRequests === 'object') {
      for (const [rId, fr] of Object.entries(data.friendRequests) as [string, any][]) {
        state.friendRequests.set(rId, fr);
      }
    }
    if (data.friends && typeof data.friends === 'object') {
      for (const [fId, rel] of Object.entries(data.friends) as [string, any][]) {
        state.friends.set(fId, rel);
      }
    }
    if (data.users && typeof data.users === 'object') {
      for (const [uId, prof] of Object.entries(data.users) as [string, any][]) {
        const prev = state.users.get(uId) || { uid: uId };
        state.users.set(uId, { ...prev, ...prof });
      }
    }
    if (Array.isArray(data.incomingCalls)) {
      for (const session of data.incomingCalls as CallSession[]) {
        state.calls.set(session.id, session);
        incomingCallListeners.forEach((cb) => cb(session));
      }
    }
    notifyUserStateListeners();
  } catch {
    // non-fatal if relay endpoint unreachable
  }
}

export function subscribeRelayUserState(uid: string, onChange: () => void): () => void {
  userStateListeners.add(onChange);
  void ensureEventStreamConnected();

  if (bootstrappedUid !== uid || !bootstrapPromise) {
    bootstrappedUid = uid;
    bootstrapPromise = refreshRelayBootstrap(uid);
  }

  return () => {
    userStateListeners.delete(onChange);
  };
}

export function subscribeRelayChatMessages(chatId: string, onChange: () => void): () => void {
  let subs = chatMessageListeners.get(chatId);
  if (!subs) {
    subs = new Set();
    chatMessageListeners.set(chatId, subs);
  }
  subs.add(onChange);
  void ensureEventStreamConnected();

  void (async () => {
    try {
      const data = await relayFetch(`/api/relay/chats/${encodeURIComponent(chatId)}/messages`);
      if (!data) return;
      if (Array.isArray(data.messages)) {
        const msgMap = state.messagesByChat.get(chatId) || new Map<string, ChatMessage>();
        for (const m of data.messages as ChatMessage[]) {
          if (m?.id) msgMap.set(m.id, m);
        }
        state.messagesByChat.set(chatId, msgMap);
      }
      if (data.patches && typeof data.patches === 'object') {
        const patchMap = state.patchesByChat.get(chatId) || new Map<string, RelayMessagePatch>();
        for (const [mId, patch] of Object.entries(data.patches) as [string, RelayMessagePatch][]) {
          patchMap.set(mId, patch);
        }
        state.patchesByChat.set(chatId, patchMap);
      }
      notifyChatMessageListeners(chatId);
    } catch {
      // ignore
    }
  })();

  return () => {
    const s = chatMessageListeners.get(chatId);
    if (s) {
      s.delete(onChange);
      if (s.size === 0) chatMessageListeners.delete(chatId);
    }
  };
}

// ============================================================================
// Idempotent Merge Helpers (Firestore Snapshots + Relay State)
// ============================================================================

export function mergeChatsWithRelay(firestoreChats: ChatRoom[], currentUid: string): ChatRoom[] {
  const byId = new Map<string, ChatRoom>();
  for (const fc of firestoreChats) {
    byId.set(fc.id, { ...fc });
  }

  state.chats.forEach((rc, chatId) => {
    const existing = byId.get(chatId);
    if (!existing) {
      if (Array.isArray(rc.participants) && rc.participants.includes(currentUid)) {
        byId.set(chatId, {
          id: chatId,
          participants: rc.participants,
          isGroup: Boolean(rc.isGroup),
          groupName: rc.groupName,
          groupAvatar: rc.groupAvatar,
          adminUids: rc.adminUids,
          createdBy: rc.createdBy,
          lastMessage: rc.lastMessage || '',
          lastMessageSenderId: rc.lastMessageSenderId || '',
          lastMessageTime: rc.lastMessageTime || Date.now(),
          updatedAt: rc.updatedAt || Date.now(),
          unreadCounts: rc.unreadCounts || {},
          typing: rc.typing || {}
        });
      }
      return;
    }

    const fsUpdated = toMillis(existing.updatedAt);
    const relayUpdated = toMillis(rc.updatedAt);
    const mergedParticipants = Array.isArray(rc.participants) && rc.participants.length > 0
      ? rc.participants
      : existing.participants;

    if (!mergedParticipants.includes(currentUid)) {
      byId.delete(chatId);
      return;
    }

    const mergedUnread = { ...(existing.unreadCounts || {}) };
    if (rc.unreadCounts) {
      for (const [u, val] of Object.entries(rc.unreadCounts)) {
        if (val === 0 || relayUpdated >= fsUpdated) {
          mergedUnread[u] = val;
        }
      }
    }

    byId.set(chatId, {
      ...existing,
      participants: mergedParticipants,
      ...(rc.groupName !== undefined && relayUpdated >= fsUpdated ? { groupName: rc.groupName } : {}),
      ...(rc.groupAvatar !== undefined && relayUpdated >= fsUpdated ? { groupAvatar: rc.groupAvatar } : {}),
      ...(rc.adminUids !== undefined && relayUpdated >= fsUpdated ? { adminUids: rc.adminUids } : {}),
      ...(relayUpdated >= fsUpdated && rc.lastMessage !== undefined
        ? {
            lastMessage: rc.lastMessage,
            lastMessageSenderId: rc.lastMessageSenderId ?? existing.lastMessageSenderId,
            lastMessageTime: rc.lastMessageTime ?? existing.lastMessageTime,
            updatedAt: rc.updatedAt
          }
        : {}),
      unreadCounts: mergedUnread
    });
  });

  // Overlay ephemeral live typing states
  byId.forEach((chat, chatId) => {
    const typingOverride = state.typingByChat.get(chatId);
    if (typingOverride) {
      chat.typing = { ...(chat.typing || {}), ...typingOverride };
    }
  });

  const result = Array.from(byId.values());
  result.sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
  return result;
}

export function mergeMessagesWithRelay(chatId: string, firestoreMessages: ChatMessage[]): ChatMessage[] {
  const relayMsgs = state.messagesByChat.get(chatId);
  const patches = state.patchesByChat.get(chatId);

  const mergedById = new Map<string, ChatMessage>();
  const seenClientUploadIds = new Set<string>();

  for (const fm of firestoreMessages) {
    const patch = patches?.get(fm.id);
    if (patch?.deletedForEveryone) continue;

    let msg: ChatMessage = fm;
    if (patch) {
      msg = {
        ...fm,
        reactions: patch.reactions !== undefined ? patch.reactions : fm.reactions,
        deletedFor: patch.deletedFor
          ? Array.from(new Set([...(fm.deletedFor || []), ...patch.deletedFor]))
          : fm.deletedFor,
        readBy: patch.readByAdd
          ? Array.from(new Set([...(fm.readBy || []), ...patch.readByAdd]))
          : fm.readBy
      };
    }

    mergedById.set(msg.id, msg);
    if (msg.clientUploadId) seenClientUploadIds.add(msg.clientUploadId);
  }

  if (relayMsgs) {
    relayMsgs.forEach((rm) => {
      const patch = patches?.get(rm.id);
      if (patch?.deletedForEveryone) return;
      if (mergedById.has(rm.id)) return;
      if (rm.clientUploadId && seenClientUploadIds.has(rm.clientUploadId)) return;
      mergedById.set(rm.id, rm);
    });
  }

  const list = Array.from(mergedById.values());
  list.sort((a, b) => toMillis(a.timestamp) - toMillis(b.timestamp));
  return list;
}

export function getRelayUserOverride(uid: string): Partial<UserProfile> | undefined {
  return state.users.get(uid);
}

export function mergeFriendRequestsWithRelay(
  firestoreReqs: FriendRequest[],
  uid: string,
  direction: 'incoming' | 'outgoing'
): FriendRequest[] {
  const map = new Map<string, FriendRequest>();
  for (const r of firestoreReqs) {
    map.set(r.id, r);
  }
  state.friendRequests.forEach((rr, id) => {
    if (rr.deleted) {
      map.delete(id);
      return;
    }
    if (direction === 'incoming' && rr.toUid === uid) {
      map.set(id, rr);
    } else if (direction === 'outgoing' && rr.fromUid === uid) {
      map.set(id, rr);
    }
  });
  return Array.from(map.values());
}

export function mergeFriendUidsWithRelay(firestoreFriendUids: string[], currentUid: string): string[] {
  const set = new Set<string>(firestoreFriendUids);
  state.friends.forEach((rel) => {
    if (rel.deleted && rel.id) {
      const parts = rel.id.split('_');
      const other = parts.find((u) => u !== currentUid);
      if (other) set.delete(other);
      return;
    }
    if (Array.isArray(rel.users) && rel.users.includes(currentUid)) {
      const other = rel.users.find((u) => u !== currentUid);
      if (other) set.add(other);
    }
  });
  return Array.from(set);
}

export function isRelayFriend(uid1: string, uid2: string): boolean {
  const id = [uid1, uid2].sort().join('_');
  const rel = state.friends.get(id);
  return Boolean(rel && !rel.deleted);
}

// ============================================================================
// Relay Write Operations
// ============================================================================

export async function relayUpsertChat(payload: Record<string, any>): Promise<boolean> {
  try {
    const res = await relayFetch('/api/relay/chats', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (res?.chat?.id) {
      state.chats.set(res.chat.id, res.chat);
      notifyUserStateListeners();
      return true;
    }
  } catch (err) {
    console.warn('Relay chat upsert warning:', err);
  }
  return false;
}

export async function relaySendMessage(
  chatId: string,
  payload: Record<string, any>
): Promise<{ ok: boolean; recipients: string[]; chat?: any }> {
  const res = await relayFetch(`/api/relay/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  if (!res?.ok) {
    throw new Error('Could not deliver message via server relay.');
  }
  if (res.message?.id) {
    let chatMap = state.messagesByChat.get(chatId);
    if (!chatMap) {
      chatMap = new Map();
      state.messagesByChat.set(chatId, chatMap);
    }
    chatMap.set(res.message.id, res.message);
    notifyChatMessageListeners(chatId);
  }
  if (res.chat?.id) {
    state.chats.set(res.chat.id, res.chat);
    notifyUserStateListeners();
  }
  return {
    ok: true,
    recipients: Array.isArray(res.recipients) ? res.recipients : [],
    chat: res.chat
  };
}

export async function relayMarkChatRead(
  chatId: string,
  uid: string,
  messageIds: string[] = []
): Promise<void> {
  try {
    await relayFetch(`/api/relay/chats/${encodeURIComponent(chatId)}/read`, {
      method: 'POST',
      body: JSON.stringify({ uid, messageIds })
    });
  } catch {
    // ignore
  }
}

export async function relaySetTyping(
  chatId: string,
  userId: string,
  isTyping: boolean
): Promise<void> {
  try {
    await relayFetch(`/api/relay/chats/${encodeURIComponent(chatId)}/typing`, {
      method: 'POST',
      body: JSON.stringify({ userId, isTyping })
    });
  } catch {
    // ignore
  }
}

export async function relayToggleReaction(
  chatId: string,
  messageId: string,
  userId: string,
  emoji: string,
  baseReactions?: Record<string, string>
): Promise<void> {
  await relayFetch(
    `/api/relay/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/reaction`,
    {
      method: 'POST',
      body: JSON.stringify({ userId, emoji, baseReactions })
    }
  );
}

export async function relayDeleteMessage(
  chatId: string,
  messageId: string,
  mode: 'everyone' | 'me',
  uid?: string
): Promise<void> {
  await relayFetch(
    `/api/relay/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/delete`,
    {
      method: 'POST',
      body: JSON.stringify({ mode, uid })
    }
  );
}

export async function relaySendFriendRequest(request: FriendRequest): Promise<void> {
  const res = await relayFetch('/api/relay/friends/request', {
    method: 'POST',
    body: JSON.stringify({ request })
  });
  if (res?.request?.id) {
    state.friendRequests.set(res.request.id, res.request);
    notifyUserStateListeners();
  }
}

export async function relayAcceptFriendRequest(request: FriendRequest): Promise<void> {
  const res = await relayFetch('/api/relay/friends/accept', {
    method: 'POST',
    body: JSON.stringify({ request })
  });
  if (res?.friendship?.id) {
    state.friends.set(res.friendship.id, res.friendship);
    if (request.id) {
      state.friendRequests.set(request.id, { id: request.id, deleted: true } as any);
    }
    notifyUserStateListeners();
  }
}

export async function relayRejectFriendRequest(requestId: string): Promise<void> {
  await relayFetch('/api/relay/friends/reject', {
    method: 'POST',
    body: JSON.stringify({ requestId })
  });
  state.friendRequests.set(requestId, { id: requestId, deleted: true } as any);
  notifyUserStateListeners();
}

export async function relayRemoveFriend(friendshipId: string): Promise<void> {
  await relayFetch('/api/relay/friends/remove', {
    method: 'POST',
    body: JSON.stringify({ friendshipId })
  });
  state.friends.set(friendshipId, { id: friendshipId, deleted: true } as any);
  notifyUserStateListeners();
}

export async function relayUpdateUser(uid: string, updates: Record<string, any>): Promise<void> {
  try {
    const res = await relayFetch(`/api/relay/users/${encodeURIComponent(uid)}`, {
      method: 'POST',
      body: JSON.stringify(updates)
    });
    if (res?.profile?.uid) {
      const prev = state.users.get(uid) || { uid };
      state.users.set(uid, { ...prev, ...res.profile });
      notifyUserStateListeners();
    }
  } catch {
    // non-fatal
  }
}

// ============================================================================
// WebRTC Call Signaling Relay
// ============================================================================

export async function relayCreateCall(session: Omit<CallSession, 'id'> & { id?: string }): Promise<string> {
  const res = await relayFetch('/api/relay/calls', {
    method: 'POST',
    body: JSON.stringify({ session })
  });
  if (!res?.session?.id) {
    throw new Error('Could not initialize call signaling.');
  }
  state.calls.set(res.session.id, res.session);
  return res.session.id;
}

export async function relayPatchCall(callId: string, patch: Record<string, any>): Promise<void> {
  try {
    const res = await relayFetch(`/api/relay/calls/${encodeURIComponent(callId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
    if (res?.session?.id) {
      state.calls.set(res.session.id, res.session);
    }
  } catch {
    // ignore
  }
}

export async function relayAddIceCandidate(
  callId: string,
  role: 'caller' | 'recipient',
  candidate: RTCIceCandidateInit
): Promise<void> {
  try {
    await relayFetch(`/api/relay/calls/${encodeURIComponent(callId)}/candidates`, {
      method: 'POST',
      body: JSON.stringify({ role, candidate })
    });
  } catch {
    // ignore
  }
}

export function subscribeRelayCallSession(
  callId: string,
  onUpdate: (session: CallSession | null) => void
): () => void {
  let subs = callListeners.get(callId);
  if (!subs) {
    subs = new Set();
    callListeners.set(callId, subs);
  }
  subs.add(onUpdate);
  void ensureEventStreamConnected();

  const cached = state.calls.get(callId);
  if (cached) onUpdate(cached);

  void (async () => {
    try {
      const data = await relayFetch(`/api/relay/calls/${encodeURIComponent(callId)}`);
      if (data?.session) {
        state.calls.set(callId, data.session);
        onUpdate(data.session);
      }
    } catch {
      // ignore if call lives in Firestore instead
    }
  })();

  return () => {
    const set = callListeners.get(callId);
    if (set) {
      set.delete(onUpdate);
      if (set.size === 0) callListeners.delete(callId);
    }
  };
}

export function subscribeRelayIncomingCalls(
  currentUid: string,
  onIncoming: (session: CallSession) => void
): () => void {
  const wrapped = (session: CallSession) => {
    if (session.recipientUid === currentUid && session.status === 'ringing') {
      onIncoming(session);
    }
  };
  incomingCallListeners.add(wrapped);
  void ensureEventStreamConnected();
  return () => {
    incomingCallListeners.delete(wrapped);
  };
}

export function subscribeRelayIceCandidates(
  callId: string,
  remoteRole: 'caller' | 'recipient',
  onCandidate: (candidate: RTCIceCandidateInit) => void
): () => void {
  const key = `${callId}::${remoteRole}`;
  let subs = iceCandidateListeners.get(key);
  if (!subs) {
    subs = new Set();
    iceCandidateListeners.set(key, subs);
  }
  subs.add(onCandidate);
  void ensureEventStreamConnected();

  void (async () => {
    try {
      const data = await relayFetch(`/api/relay/calls/${encodeURIComponent(callId)}`);
      const list =
        remoteRole === 'caller' ? data?.callerCandidates : data?.recipientCandidates;
      if (Array.isArray(list)) {
        list.forEach((c: RTCIceCandidateInit) => onCandidate(c));
      }
    } catch {
      // ignore
    }
  })();

  return () => {
    const set = iceCandidateListeners.get(key);
    if (set) {
      set.delete(onCandidate);
      if (set.size === 0) iceCandidateListeners.delete(key);
    }
  };
}
