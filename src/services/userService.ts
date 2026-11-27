import { 
  doc, 
  getDoc, 
  setDoc, 
  updateDoc, 
  deleteDoc,
  collection, 
  query, 
  getDocs, 
  serverTimestamp, 
  limit,
  where,
  onSnapshot
} from 'firebase/firestore';
import { db } from '../firebase';
import { UserProfile } from '../types';
import {
  ensureFirestoreWriteAllowed,
  isQuotaExceededError,
  markFirestoreWriteQuotaExhausted
} from '../utils/firestoreQuotaGuard';
import { getRelayUserOverride, relayUpdateUser } from './relayClient';

const lastPresenceWriteByUid = new Map<string, { status: 'online' | 'offline'; at: number }>();

// Generate a random 4-digit unique tag e.g. "#4829"
export const generateUserTag = (): string => {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `#${num}`;
};

export const withTimeout = <T>(promise: Promise<T>, ms: number = 4000, errorMsg: string = 'Operation timed out'): Promise<T> => {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms))
  ]);
};

const ACCOUNTS_KEY = 'connexa_registered_accounts';

export const getLocalRegisteredAccounts = (): UserProfile[] => {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

export const saveLocalRegisteredAccount = (profile: UserProfile): void => {
  try {
    const accounts = getLocalRegisteredAccounts();
    const existingIndex = accounts.findIndex(
      a => (a.email && profile.email && a.email.toLowerCase() === profile.email.toLowerCase()) || 
           a.uid === profile.uid || 
           (a.username && profile.username && a.username.toLowerCase() === profile.username.toLowerCase())
    );
    if (existingIndex >= 0) {
      accounts[existingIndex] = { ...accounts[existingIndex], ...profile };
    } else {
      accounts.push(profile);
    }
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  } catch (e) {
    console.warn('Could not save account locally:', e);
  }
};

export const findAccountByEmail = async (email: string): Promise<UserProfile | null> => {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return null;

  // 1. Check local registered accounts
  const localAccounts = getLocalRegisteredAccounts();
  const foundLocal = localAccounts.find(a => a.email?.toLowerCase() === cleanEmail);
  if (foundLocal) return foundLocal;

  // 2. Query Firestore
  try {
    const usersRef = collection(db, 'users');
    const q = query(usersRef, where('email', '==', cleanEmail), limit(1));
    const snap = await withTimeout(getDocs(q), 3000, 'Find account timeout');
    if (!snap.empty) {
      const prof = snap.docs[0].data() as UserProfile;
      saveLocalRegisteredAccount(prof);
      return prof;
    }
  } catch (err) {
    console.warn('Firestore query for email failed:', err);
  }

  return null;
};

export const getUserProfile = async (uid: string): Promise<UserProfile | null> => {
  if (!uid) return null;

  // Check local first
  const localAccounts = getLocalRegisteredAccounts();
  const localMatch = localAccounts.find(a => a.uid === uid);

  try {
    const userDoc = await withTimeout(getDoc(doc(db, 'users', uid)), 3500, 'Fetch profile timeout');
    if (userDoc.exists()) {
      const data = userDoc.data();
      const prof: UserProfile = {
        uid,
        email: data.email || localMatch?.email || '',
        displayName: data.displayName || localMatch?.displayName || 'Connexa User',
        username: data.username || localMatch?.username || `user_${uid.slice(0, 5)}`,
        userTag: data.userTag || localMatch?.userTag || '#1000',
        photoURL: data.photoURL || localMatch?.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${uid}`,
        bio: data.bio !== undefined ? data.bio : (localMatch?.bio || ''),
        status: data.status || 'online',
        lastSeen: data.lastSeen || serverTimestamp(),
        createdAt: data.createdAt || serverTimestamp()
      };
      const relayOverride = getRelayUserOverride(uid);
      const mergedProf = relayOverride ? ({ ...prof, ...relayOverride, uid } as UserProfile) : prof;
      saveLocalRegisteredAccount(mergedProf);
      return mergedProf;
    }
  } catch (error) {
    console.warn('Error fetching user profile from Firestore:', error);
  }

  const relayOnly = getRelayUserOverride(uid);
  if (localMatch || relayOnly) {
    return { ...(localMatch || ({} as UserProfile)), ...(relayOnly || {}), uid } as UserProfile;
  }
  return null;
};

export const checkUsernameAvailable = async (username: string): Promise<boolean> => {
  const cleanUsername = username.toLowerCase().trim().replace(/[^a-z0-9_]/g, '');
  if (!cleanUsername || cleanUsername.length < 3) return false;

  // Check local accounts first
  const localAccounts = getLocalRegisteredAccounts();
  const isTakenLocally = localAccounts.some(a => a.username?.toLowerCase() === cleanUsername);
  if (isTakenLocally) return false;

  try {
    const usernameDoc = await withTimeout(getDoc(doc(db, 'usernames', cleanUsername)), 2500, 'Check username timeout');
    return !usernameDoc.exists();
  } catch (error) {
    console.warn('Error checking username availability:', error);
    return !isTakenLocally;
  }
};

export const createUserProfile = async (
  uid: string, 
  email: string, 
  displayName: string, 
  rawUsername: string,
  photoURL?: string,
  bio?: string
): Promise<UserProfile> => {
  const cleanUsername = rawUsername.toLowerCase().trim().replace(/[^a-z0-9_]/g, '') || `user_${uid.slice(0, 6)}`;
  const userTag = generateUserTag();
  const defaultPhoto = photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${cleanUsername}`;
  const defaultBio = bio !== undefined ? bio : 'Hey there! I am using Connexa to stay connected.';

  const profile: UserProfile = {
    uid,
    email: email || '',
    displayName: displayName || cleanUsername,
    username: cleanUsername,
    userTag,
    photoURL: defaultPhoto,
    bio: defaultBio,
    status: 'online',
    lastSeen: serverTimestamp(),
    createdAt: serverTimestamp()
  };

  // Always save to local accounts registry
  saveLocalRegisteredAccount(profile);

  let savedToFs = false;
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      await setDoc(doc(db, 'users', uid), profile, { merge: true });
      // Reserve username mapping
      await setDoc(doc(db, 'usernames', cleanUsername), { uid }, { merge: true });
      savedToFs = true;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        console.warn('Could not persist profile to Firestore, saved locally:', err);
      }
    }
  }

  if (!savedToFs) {
    void relayUpdateUser(uid, {
      uid,
      email: profile.email,
      displayName: profile.displayName,
      username: profile.username,
      userTag: profile.userTag,
      photoURL: profile.photoURL,
      bio: profile.bio,
      status: 'online',
      lastSeen: Date.now(),
      createdAt: Date.now()
    });
  }

  return profile;
};

export const updateUserProfile = async (
  uid: string, 
  updates: Partial<UserProfile>
): Promise<UserProfile | null> => {
  if (!uid) return null;

  // 1. Immediately update local storage so refresh or offline mode has the updated bio & photo
  const localAccounts = getLocalRegisteredAccounts();
  const existingIdx = localAccounts.findIndex(a => a.uid === uid);
  let updatedProf: UserProfile;

  if (existingIdx >= 0) {
    updatedProf = {
      ...localAccounts[existingIdx],
      ...updates,
      uid
    };
    localAccounts[existingIdx] = updatedProf;
  } else {
    updatedProf = {
      uid,
      displayName: updates.displayName || 'Connexa User',
      username: updates.username || `user_${uid.slice(0, 5)}`,
      userTag: updates.userTag || '#1000',
      email: updates.email || '',
      photoURL: updates.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${uid}`,
      bio: updates.bio || '',
      status: updates.status || 'online',
      lastSeen: serverTimestamp(),
      createdAt: serverTimestamp(),
      ...updates
    };
    localAccounts.push(updatedProf);
  }
  saveLocalRegisteredAccount(updatedProf);

  // 2. Persist to Firestore with merge: true (or sync via server relay when quota is exhausted)
  let savedToFs = false;
  if (await ensureFirestoreWriteAllowed({ silent: true })) {
    try {
      const ref = doc(db, 'users', uid);
      await setDoc(
        ref,
        {
          ...updates,
          lastSeen: serverTimestamp()
        },
        { merge: true }
      );
      savedToFs = true;
    } catch (e) {
      if (isQuotaExceededError(e)) {
        markFirestoreWriteQuotaExhausted();
      } else {
        console.warn('Firestore update profile warning:', e);
      }
    }
  }

  if (!savedToFs) {
    const cleanUpdates: Record<string, any> = { ...updates, lastSeen: Date.now() };
    delete cleanUpdates.createdAt;
    void relayUpdateUser(uid, cleanUpdates);
  }

  return updatedProf;
};

export const updateUserPresence = async (
  uid: string,
  status: 'online' | 'offline' = 'online'
): Promise<void> => {
  if (!uid) return;

  const now = Date.now();
  const prev = lastPresenceWriteByUid.get(uid);
  // Throttle repeated 'online' heartbeats to at most once per 2 minutes (isUserOnline window is 3 minutes)
  if (prev && prev.status === status && status === 'online' && now - prev.at < 120000) {
    return;
  }

  if (!(await ensureFirestoreWriteAllowed({ silent: true }))) {
    return;
  }

  try {
    lastPresenceWriteByUid.set(uid, { status, at: now });
    const ref = doc(db, 'users', uid);
    await updateDoc(ref, {
      status,
      lastSeen: serverTimestamp()
    });
  } catch (e) {
    if (isQuotaExceededError(e)) {
      markFirestoreWriteQuotaExhausted();
    } else {
      console.warn('Firestore presence update warning:', e);
    }
  }
};

export const isUserOnline = (user?: UserProfile | null): boolean => {
  if (!user) return false;
  if (user.status === 'offline') return false;

  if (!user.lastSeen) {
    return user.status === 'online';
  }

  try {
    let lastSeenMs: number = 0;
    if (typeof user.lastSeen === 'number') {
      lastSeenMs = user.lastSeen;
    } else if (user.lastSeen?.toMillis && typeof user.lastSeen.toMillis === 'function') {
      lastSeenMs = user.lastSeen.toMillis();
    } else if (user.lastSeen?.seconds) {
      lastSeenMs = user.lastSeen.seconds * 1000;
    } else {
      lastSeenMs = new Date(user.lastSeen).getTime();
    }

    if (isNaN(lastSeenMs) || lastSeenMs <= 0) {
      return user.status === 'online';
    }

    // Consider online if active within last 3 minutes (180,000 ms)
    const THREE_MINUTES = 3 * 60 * 1000;
    const now = Date.now();
    return (now - lastSeenMs) < THREE_MINUTES;
  } catch {
    return user.status === 'online';
  }
};

export const formatLastSeen = (user?: UserProfile | null): string => {
  if (!user) return 'Offline';
  if (isUserOnline(user)) return 'Online';
  if (!user.lastSeen) return 'Offline';
  try {
    let lastSeenMs = 0;
    if (typeof user.lastSeen === 'number') {
      lastSeenMs = user.lastSeen;
    } else if (user.lastSeen?.toMillis && typeof user.lastSeen.toMillis === 'function') {
      lastSeenMs = user.lastSeen.toMillis();
    } else if (user.lastSeen?.seconds) {
      lastSeenMs = user.lastSeen.seconds * 1000;
    } else {
      lastSeenMs = new Date(user.lastSeen).getTime();
    }

    if (isNaN(lastSeenMs) || lastSeenMs <= 0) return 'Offline';

    const diffMinutes = Math.floor((Date.now() - lastSeenMs) / 60000);
    if (diffMinutes < 1) return 'Active just now';
    if (diffMinutes < 60) return `Active ${diffMinutes}m ago`;
    const diffHours = Math.floor(diffMinutes / 60);
    if (diffHours < 24) return `Active ${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `Active ${diffDays}d ago`;
  } catch {
    return 'Offline';
  }
};

export const subscribeToUserProfile = (uid: string, callback: (profile: UserProfile | null) => void) => {
  return onSnapshot(
    doc(db, 'users', uid),
    (docSnap) => {
      if (docSnap.exists()) {
        const prof = docSnap.data() as UserProfile;
        saveLocalRegisteredAccount(prof);
        callback(prof);
      } else {
        callback(null);
      }
    },
    (err) => {
      console.warn(`Error subscribing to user profile ${uid}:`, err);
    }
  );
};

export const searchUsers = async (searchTerm: string, currentUid: string): Promise<UserProfile[]> => {
  const term = searchTerm.trim().toLowerCase().replace(/^@/, '');

  const candidatesMap = new Map<string, UserProfile>();

  // 1. Add local registered accounts
  const localAccounts = getLocalRegisteredAccounts();
  localAccounts.forEach(u => {
    if (u && u.uid && u.uid !== currentUid) {
      candidatesMap.set(u.uid, u);
    }
  });

  // 2. Query Firestore users
  try {
    const usersRef = collection(db, 'users');
    const snapshot = await withTimeout(getDocs(query(usersRef, limit(40))), 3500, 'Search timeout');
    snapshot.forEach((docSnap) => {
      const data = docSnap.data() as UserProfile;
      if (data && data.uid && data.uid !== currentUid) {
        candidatesMap.set(data.uid, data);
      }
    });
  } catch (error) {
    console.warn('Firestore search query warning:', error);
  }

  const allCandidates = Array.from(candidatesMap.values());

  if (!term) {
    return allCandidates;
  }

  return allCandidates.filter((data) => {
    const nameMatch = data.displayName?.toLowerCase().includes(term);
    const usernameMatch = data.username?.toLowerCase().includes(term);
    const tagMatch = data.userTag?.toLowerCase().includes(term);
    const uidMatch = data.uid?.toLowerCase().includes(term);
    const emailMatch = data.email?.toLowerCase().includes(term);
    const combinedMatch = `@${data.username}${data.userTag}`.toLowerCase().includes(term);

    return nameMatch || usernameMatch || tagMatch || uidMatch || emailMatch || combinedMatch;
  });
};

export const saveUserPushToken = async (
  uid: string,
  token: string,
  platform: 'android' | 'web' | 'ios' = 'android'
): Promise<void> => {
  if (!uid || !token) return;
  const tokenKey = token.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-80);
  const dedupeKey = `connexa_push_tok_${uid}_${tokenKey}`;
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(dedupeKey) === token) {
      return;
    }
  } catch {
    // ignore
  }

  const tokenRecord = {
    token,
    platform,
    updatedAt: Date.now()
  };

  if (!(await ensureFirestoreWriteAllowed({ silent: true }))) {
    await relayUpdateUser(uid, { pushTokens: { [tokenKey]: tokenRecord } });
    return;
  }

  try {
    const userRef = doc(db, 'users', uid);
    await updateDoc(userRef, {
      [`pushTokens.${tokenKey}`]: tokenRecord
    });
    try {
      localStorage.setItem(dedupeKey, token);
    } catch {
      // ignore
    }
  } catch (e) {
    if (isQuotaExceededError(e)) {
      markFirestoreWriteQuotaExhausted();
      await relayUpdateUser(uid, { pushTokens: { [tokenKey]: tokenRecord } });
    } else {
      console.warn('Could not save push token to Firestore:', e);
    }
  }
};

export const saveUserPushSubscription = async (
  uid: string,
  sub: any
): Promise<void> => {
  if (!uid || !sub) return;
  try {
    const json = typeof sub.toJSON === 'function' ? sub.toJSON() : sub;
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return;
    const subKey = btoa(json.endpoint).replace(/[^a-zA-Z0-9_-]/g, '_').slice(-60);
    const sig = `${json.endpoint}|${json.keys.p256dh}|${json.keys.auth}`;
    const dedupeKey = `connexa_push_sub_${uid}_${subKey}`;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(dedupeKey) === sig) {
        return;
      }
    } catch {
      // ignore
    }

    const subRecord = {
      endpoint: json.endpoint,
      keys: {
        p256dh: json.keys.p256dh,
        auth: json.keys.auth
      },
      updatedAt: Date.now()
    };

    if (!(await ensureFirestoreWriteAllowed({ silent: true }))) {
      await relayUpdateUser(uid, { pushSubscriptions: { [subKey]: subRecord } });
      return;
    }

    const userRef = doc(db, 'users', uid);
    await updateDoc(userRef, {
      [`pushSubscriptions.${subKey}`]: subRecord
    });
    try {
      localStorage.setItem(dedupeKey, sig);
    } catch {
      // ignore
    }
  } catch (e) {
    if (isQuotaExceededError(e)) {
      markFirestoreWriteQuotaExhausted();
    } else {
      console.warn('Could not save push subscription to Firestore:', e);
    }
  }
};

/**
 * Permanently delete a user profile, releasing their username handle,
 * removing friend relationships, and purging local storage account references.
 */
export const deleteUserProfile = async (uid: string): Promise<boolean> => {
  if (!uid) return false;

  try {
    // 1. Fetch user doc to get username
    let username = '';
    const userDocRef = doc(db, 'users', uid);
    try {
      const userDocSnap = await getDoc(userDocRef);
      if (userDocSnap.exists()) {
        username = userDocSnap.data().username || '';
      }
    } catch (e) {
      console.warn('Could not read user doc prior to deletion:', e);
    }

    if (!username) {
      const localAcc = getLocalRegisteredAccounts().find(a => a.uid === uid);
      if (localAcc) username = localAcc.username || '';
    }

    if (await ensureFirestoreWriteAllowed({ silent: true })) {
      // 2. Delete user document from Firestore
      await deleteDoc(userDocRef).catch(e => {
        if (isQuotaExceededError(e)) markFirestoreWriteQuotaExhausted();
        else console.warn('Error deleting user doc:', e);
      });

      // 3. Delete username mapping from Firestore
      if (username) {
        const cleanUsername = username.toLowerCase().trim().replace(/[^a-z0-9_]/g, '');
        if (cleanUsername) {
          await deleteDoc(doc(db, 'usernames', cleanUsername)).catch(e => {
            if (isQuotaExceededError(e)) markFirestoreWriteQuotaExhausted();
            else console.warn('Error releasing username:', e);
          });
        }
      }

      // 4. Remove friend requests involving this user
      try {
        const reqsRef = collection(db, 'friendRequests');
        const qFrom = query(reqsRef, where('fromUid', '==', uid));
        const snapFrom = await getDocs(qFrom);
        snapFrom.forEach(d => deleteDoc(d.ref).catch(() => {}));

        const qTo = query(reqsRef, where('toUid', '==', uid));
        const snapTo = await getDocs(qTo);
        snapTo.forEach(d => deleteDoc(d.ref).catch(() => {}));
      } catch (e) {
        console.warn('Could not clean friend requests during user deletion:', e);
      }

      // 5. Remove friendships involving this user
      try {
        const friendsRef = collection(db, 'friends');
        const qFriends = query(friendsRef, where('users', 'array-contains', uid));
        const snapFriends = await getDocs(qFriends);
        snapFriends.forEach(d => deleteDoc(d.ref).catch(() => {}));
      } catch (e) {
        console.warn('Could not clean friendships during user deletion:', e);
      }
    }

    // 6. Clean up local accounts cache and storage keys
    try {
      const localAccounts = getLocalRegisteredAccounts().filter(a => a.uid !== uid);
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(localAccounts));
      if (localStorage.getItem('connexa_last_uid') === uid) {
        localStorage.removeItem('connexa_last_uid');
      }
      localStorage.removeItem('connexa_demo_guest_session');
    } catch (e) {
      console.warn('Could not clean local storage on profile deletion:', e);
    }

    return true;
  } catch (err) {
    console.warn('Error during deleteUserProfile:', err);
    throw err;
  }
};

