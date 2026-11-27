import {
  doc,
  setDoc,
  deleteDoc,
  getDoc,
  collection,
  query,
  where,
  onSnapshot,
  serverTimestamp
} from 'firebase/firestore';
import { db } from '../firebase';
import { UserProfile, FriendRequest, FriendRelation } from '../types';
import { getUserProfile } from './userService';
import { dispatchBackgroundPushNotification } from './notificationService';
import {
  ensureFirestoreWriteAllowed,
  handleCaughtFirestoreWriteError,
  isQuotaExceededError,
  markFirestoreWriteQuotaExhausted
} from '../utils/firestoreQuotaGuard';
import {
  isRelayFriend,
  mergeFriendRequestsWithRelay,
  mergeFriendUidsWithRelay,
  relayAcceptFriendRequest,
  relayRejectFriendRequest,
  relayRemoveFriend,
  relaySendFriendRequest,
  subscribeRelayUserState
} from './relayClient';

export const getFriendshipId = (uid1: string, uid2: string): string => {
  return [uid1, uid2].sort().join('_');
};

export const getFriendRequestId = (fromUid: string, toUid: string): string => {
  return `${fromUid}_${toUid}`;
};

export const sendFriendRequest = async (
  currentUser: UserProfile,
  targetUser: UserProfile
): Promise<void> => {
  const reqId = getFriendRequestId(currentUser.uid, targetUser.uid);
  const reqRef = doc(db, 'friendRequests', reqId);

  const baseData: FriendRequest = {
    id: reqId,
    fromUid: currentUser.uid,
    fromUsername: currentUser.username,
    fromDisplayName: currentUser.displayName,
    fromPhotoURL: currentUser.photoURL,
    toUid: targetUser.uid,
    toUsername: targetUser.username,
    status: 'pending',
    createdAt: Date.now()
  };

  let wroteToFs = false;
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await setDoc(reqRef, {
        ...baseData,
        createdAt: serverTimestamp()
      });
      wroteToFs = true;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  if (!wroteToFs) {
    await relaySendFriendRequest(baseData);
  }

  dispatchBackgroundPushNotification({
    recipientUids: [targetUser.uid],
    title: '👋 New Friend Request',
    body: `${currentUser.displayName} (@${currentUser.username}) sent you a friend request!`,
    icon: currentUser.photoURL,
    data: {
      type: 'friend_request',
      friendUid: currentUser.uid,
      tab: 'friends'
    }
  }).catch((e) => console.warn('Friend request push dispatch warning:', e));
};

export const acceptFriendRequest = async (request: FriendRequest): Promise<void> => {
  const friendshipId = getFriendshipId(request.fromUid, request.toUid);

  let wroteToFs = false;
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await setDoc(doc(db, 'friends', friendshipId), {
        id: friendshipId,
        users: [request.fromUid, request.toUid].sort() as [string, string],
        createdAt: serverTimestamp()
      });

      await deleteDoc(doc(db, 'friendRequests', request.id));
      wroteToFs = true;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  if (!wroteToFs) {
    await relayAcceptFriendRequest(request);
  }

  dispatchBackgroundPushNotification({
    recipientUids: [request.fromUid],
    title: '🎉 Friend Request Accepted',
    body: `${request.toDisplayName || request.toUsername || 'Someone'} accepted your friend request!`,
    icon: request.fromPhotoURL,
    data: {
      type: 'friend_accepted',
      friendUid: request.toUid,
      tab: 'friends'
    }
  }).catch((e) => console.warn('Friend accept push dispatch warning:', e));
};

export const rejectOrCancelFriendRequest = async (requestId: string): Promise<void> => {
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await deleteDoc(doc(db, 'friendRequests', requestId));
      void relayRejectFriendRequest(requestId).catch(() => {});
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  await relayRejectFriendRequest(requestId);
};

export const removeFriend = async (uid1: string, uid2: string): Promise<void> => {
  const friendshipId = getFriendshipId(uid1, uid2);
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await deleteDoc(doc(db, 'friends', friendshipId));
      void relayRemoveFriend(friendshipId).catch(() => {});
      return;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        handleCaughtFirestoreWriteError(err);
      }
    }
  }

  await relayRemoveFriend(friendshipId);
};

export const checkIsFriend = async (uid1: string, uid2: string): Promise<boolean> => {
  if (isRelayFriend(uid1, uid2)) return true;
  const friendshipId = getFriendshipId(uid1, uid2);
  const friendshipDoc = await getDoc(doc(db, 'friends', friendshipId));
  return friendshipDoc.exists();
};

export const subscribeToIncomingRequests = (
  uid: string,
  callback: (requests: FriendRequest[]) => void
) => {
  const q = query(collection(db, 'friendRequests'), where('toUid', '==', uid));
  let latestFs: FriendRequest[] = [];

  const emit = () => {
    callback(mergeFriendRequestsWithRelay(latestFs, uid, 'incoming'));
  };

  const unsubFs = onSnapshot(
    q,
    (snapshot) => {
      const list: FriendRequest[] = [];
      snapshot.forEach((d) => {
        list.push(d.data() as FriendRequest);
      });
      latestFs = list;
      emit();
    },
    (err) => {
      console.warn('Error listening to incoming requests:', err);
      emit();
    }
  );

  const unsubRelay = subscribeRelayUserState(uid, emit);
  return () => {
    unsubFs();
    unsubRelay();
  };
};

export const subscribeToOutgoingRequests = (
  uid: string,
  callback: (requests: FriendRequest[]) => void
) => {
  const q = query(collection(db, 'friendRequests'), where('fromUid', '==', uid));
  let latestFs: FriendRequest[] = [];

  const emit = () => {
    callback(mergeFriendRequestsWithRelay(latestFs, uid, 'outgoing'));
  };

  const unsubFs = onSnapshot(
    q,
    (snapshot) => {
      const list: FriendRequest[] = [];
      snapshot.forEach((d) => {
        list.push(d.data() as FriendRequest);
      });
      latestFs = list;
      emit();
    },
    (err) => {
      console.warn('Error listening to outgoing requests:', err);
      emit();
    }
  );

  const unsubRelay = subscribeRelayUserState(uid, emit);
  return () => {
    unsubFs();
    unsubRelay();
  };
};

export const subscribeToFriends = (
  currentUid: string,
  callback: (friends: UserProfile[]) => void
) => {
  const q = query(collection(db, 'friends'), where('users', 'array-contains', currentUid));
  let latestFsUids: string[] = [];
  let disposed = false;

  const emit = async () => {
    if (disposed) return;
    const mergedUids = mergeFriendUidsWithRelay(latestFsUids, currentUid);
    if (mergedUids.length === 0) {
      callback([]);
      return;
    }
    const profiles = await Promise.all(mergedUids.map((uid) => getUserProfile(uid)));
    if (!disposed) {
      callback(profiles.filter((p): p is UserProfile => p !== null));
    }
  };

  const unsubFs = onSnapshot(
    q,
    async (snapshot) => {
      const friendUids: string[] = [];
      snapshot.forEach((d) => {
        const data = d.data() as FriendRelation;
        const otherUid = data.users.find((u) => u !== currentUid);
        if (otherUid) friendUids.push(otherUid);
      });
      latestFsUids = friendUids;
      await emit();
    },
    (err) => {
      console.warn('Error listening to friends list:', err);
      void emit();
    }
  );

  const unsubRelay = subscribeRelayUserState(currentUid, () => {
    void emit();
  });

  return () => {
    disposed = true;
    unsubFs();
    unsubRelay();
  };
};
