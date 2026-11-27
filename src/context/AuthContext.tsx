import React, { createContext, useContext, useEffect, useState } from 'react';
import { 
  onAuthStateChanged, 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  signOut, 
  signInAnonymously,
  updateProfile as updateAuthProfile,
  User 
} from 'firebase/auth';
import { auth } from '../firebase';
import { serverTimestamp } from 'firebase/firestore';
import { UserProfile } from '../types';
import { 
  getUserProfile, 
  createUserProfile, 
  updateUserProfile, 
  withTimeout, 
  findAccountByEmail, 
  checkUsernameAvailable, 
  updateUserPresence,
  subscribeToUserProfile,
  getLocalRegisteredAccounts,
  saveLocalRegisteredAccount,
  deleteUserProfile
} from '../services/userService';

interface AuthContextType {
  currentUser: User | null;
  userProfile: UserProfile | null;
  loading: boolean;
  registerWithEmail: (email: string, pass: string, name: string, username: string, photoURL?: string) => Promise<UserProfile>;
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  loginGuest: (name?: string, username?: string, photoURL?: string) => Promise<UserProfile>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  updateProfile: (updates: Partial<UserProfile>) => Promise<void>;
  deleteAccount: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const DEMO_GUEST_KEY = 'connexa_demo_guest_session';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(() => {
    // Attempt instant rehydration from local storage to avoid flash on reload
    try {
      const savedGuest = localStorage.getItem(DEMO_GUEST_KEY);
      if (savedGuest) return JSON.parse(savedGuest);
      const lastUid = localStorage.getItem('connexa_last_uid');
      if (lastUid) {
        const localAccounts = getLocalRegisteredAccounts();
        const found = localAccounts.find(a => a.uid === lastUid);
        if (found) return found;
      }
    } catch {
      // ignore
    }
    return null;
  });
  const [loading, setLoading] = useState<boolean>(true);

  const fetchProfile = async (uid: string) => {
    const prof = await getUserProfile(uid);
    if (prof) {
      setUserProfile(prof);
      saveLocalRegisteredAccount(prof);
    }
    return prof;
  };

  // Auth State Listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        localStorage.removeItem(DEMO_GUEST_KEY);
        localStorage.setItem('connexa_last_uid', user.uid);
        setCurrentUser(user);

        // Immediate local cache lookup so bio/photo are restored instantly on refresh
        const localAccounts = getLocalRegisteredAccounts();
        const cached = localAccounts.find(a => a.uid === user.uid);
        if (cached) {
          setUserProfile(cached);
        }

        try {
          let prof = await getUserProfile(user.uid);
          if (!prof) {
            prof = await createUserProfile(
              user.uid, 
              user.email || '', 
              user.displayName || cached?.displayName || 'Connexa User', 
              cached?.username || `user_${user.uid.slice(0, 5)}`,
              cached?.photoURL || user.photoURL || undefined,
              cached?.bio || undefined
            );
          }
          if (prof) {
            setUserProfile(prof);
            saveLocalRegisteredAccount(prof);
          }
        } catch (err) {
          console.warn('Error fetching user profile on auth state change:', err);
          if (!cached) {
            const fallback: UserProfile = {
              uid: user.uid,
              email: user.email || '',
              displayName: user.displayName || 'Connexa User',
              username: `user_${user.uid.slice(0, 5)}`,
              userTag: '#1000',
              photoURL: user.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${user.uid}`,
              bio: 'Hey there! I am using Connexa to stay connected.',
              status: 'online',
              lastSeen: serverTimestamp(),
              createdAt: serverTimestamp()
            };
            setUserProfile(fallback);
            saveLocalRegisteredAccount(fallback);
          }
        }
      } else {
        // Check for local demo guest session
        const savedGuest = localStorage.getItem(DEMO_GUEST_KEY);
        if (savedGuest) {
          try {
            const guestProf = JSON.parse(savedGuest) as UserProfile;
            setCurrentUser({ uid: guestProf.uid, isAnonymous: true } as User);
            setUserProfile(guestProf);
            saveLocalRegisteredAccount(guestProf);
          } catch {
            localStorage.removeItem(DEMO_GUEST_KEY);
            setCurrentUser(null);
            setUserProfile(null);
          }
        } else {
          setCurrentUser(null);
          setUserProfile(null);
        }
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  // Real-time listener for current user's profile document in Firestore
  useEffect(() => {
    if (!currentUser?.uid) return;

    const uid = currentUser.uid;
    const unsubProfile = subscribeToUserProfile(uid, (liveProfile) => {
      if (liveProfile) {
        setUserProfile(liveProfile);
        saveLocalRegisteredAccount(liveProfile);
        if (localStorage.getItem(DEMO_GUEST_KEY)) {
          localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(liveProfile));
        }
      }
    });

    return () => unsubProfile();
  }, [currentUser?.uid]);

  // Periodically update user's lastSeen timestamp in Firestore while active
  useEffect(() => {
    if (!currentUser?.uid) return;

    const uid = currentUser.uid;
    // Initial update on active session
    updateUserPresence(uid, 'online');

    const interval = setInterval(() => {
      updateUserPresence(uid, 'online');
    }, 150000); // Heartbeat every 2.5m (isUserOnline window is 3m)

    const handleUnload = () => {
      updateUserPresence(uid, 'offline');
    };

    window.addEventListener('beforeunload', handleUnload);

    return () => {
      clearInterval(interval);
      window.removeEventListener('beforeunload', handleUnload);
    };
  }, [currentUser?.uid]);

  const registerWithEmail = async (
    email: string, 
    pass: string, 
    name: string, 
    username: string, 
    photoURL?: string
  ): Promise<UserProfile> => {
    localStorage.removeItem(DEMO_GUEST_KEY);

    const cleanUsername = username.toLowerCase().trim().replace(/[^a-z0-9_]/g, '');

    // 1. Check if username is taken
    const isAvail = await checkUsernameAvailable(cleanUsername);
    if (!isAvail) {
      throw new Error(`The username '@${cleanUsername}' is already taken. Please choose another username.`);
    }

    // 2. Check if email is already registered
    const existingByEmail = await findAccountByEmail(email);
    if (existingByEmail) {
      throw new Error(`An account with email '${email}' is already registered. Please log in.`);
    }

    let userCred: any = null;
    try {
      userCred = await withTimeout(
        createUserWithEmailAndPassword(auth, email, pass),
        8000,
        'Registration connection timed out. Please check your credentials and network.'
      );
    } catch (authErr: any) {
      console.warn('Firebase createUserWithEmailAndPassword failed or disabled:', authErr);
      if (
        authErr.code === 'auth/operation-not-allowed' || 
        authErr.code === 'auth/configuration-not-found' ||
        authErr.code === 'auth/admin-restricted-operation' ||
        authErr.message?.includes('operation-not-allowed') ||
        authErr.message?.includes('network-request-failed') ||
        authErr.message?.includes('CONFIGURATION_NOT_FOUND')
      ) {
        // Fallback to local account when Email Auth is disabled in Firebase Console
        const localUid = `local_${email.toLowerCase().replace(/[^a-z0-9]/gi, '_')}`;
        const localUserObj = { uid: localUid, email, displayName: name };
        
        const localProfile = await createUserProfile(localUid, email, name, cleanUsername, photoURL);

        localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(localProfile));
        setCurrentUser(localUserObj as User);
        setUserProfile(localProfile);
        return localProfile;
      } else if (authErr.code === 'auth/email-already-in-use') {
        throw new Error(`An account with email '${email}' is already registered. Please log in.`);
      } else {
        throw authErr;
      }
    }

    let profile: UserProfile;
    try {
      profile = await withTimeout(
        createUserProfile(userCred.user.uid, email, name, cleanUsername, photoURL),
        5000,
        'Profile creation timed out'
      );
    } catch (err) {
      console.warn('Could not save user profile to Firestore:', err);
      profile = {
        uid: userCred.user.uid,
        email,
        displayName: name,
        username: cleanUsername,
        userTag: '#1000',
        photoURL: photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${cleanUsername}`,
        bio: 'Hey there! I am using Connexa to stay connected.',
        status: 'online',
        lastSeen: serverTimestamp(),
        createdAt: serverTimestamp()
      };
    }
    setUserProfile(profile);
    return profile;
  };

  const loginWithEmail = async (email: string, pass: string): Promise<void> => {
    localStorage.removeItem(DEMO_GUEST_KEY);

    // Find existing account first
    const registeredAccount = await findAccountByEmail(email);

    let userCred: any = null;
    try {
      userCred = await withTimeout(
        signInWithEmailAndPassword(auth, email, pass),
        8000,
        'Login request timed out. Please check your network and try again.'
      );
    } catch (authErr: any) {
      console.warn('Firebase signInWithEmailAndPassword failed or disabled:', authErr);
      if (
        authErr.code === 'auth/operation-not-allowed' || 
        authErr.code === 'auth/configuration-not-found' ||
        authErr.code === 'auth/admin-restricted-operation' ||
        authErr.message?.includes('operation-not-allowed') ||
        authErr.message?.includes('network-request-failed') ||
        authErr.message?.includes('CONFIGURATION_NOT_FOUND')
      ) {
        if (registeredAccount) {
          localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(registeredAccount));
          setCurrentUser({ uid: registeredAccount.uid, email: registeredAccount.email, displayName: registeredAccount.displayName } as User);
          setUserProfile(registeredAccount);
          return;
        } else {
          throw new Error(`No account found registered with email '${email}'. Please click "Create Account" to register.`);
        }
      } else if (
        (authErr.code === 'auth/invalid-credential' || 
         authErr.code === 'auth/user-not-found' || 
         authErr.code === 'auth/wrong-password') &&
        registeredAccount &&
        registeredAccount.uid.startsWith('local_')
      ) {
        localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(registeredAccount));
        setCurrentUser({ uid: registeredAccount.uid, email: registeredAccount.email, displayName: registeredAccount.displayName } as User);
        setUserProfile(registeredAccount);
        return;
      } else {
        throw authErr;
      }
    }

    let prof = await getUserProfile(userCred.user.uid);
    if (!prof && registeredAccount) {
      prof = registeredAccount;
    }
    if (!prof) {
      throw new Error(`No account profile found for '${email}'. Please click "Register" to create an account.`);
    }

    setUserProfile(prof);
  };

  const loginGuest = async (
    name: string = 'Demo User', 
    username: string = 'demo_user', 
    photoURL?: string
  ): Promise<UserProfile> => {
    let uid = `guest_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    let userObj: any = { uid, isAnonymous: true };

    try {
      const userCred = await withTimeout(signInAnonymously(auth), 4000, 'Anonymous login timeout');
      if (userCred.user) {
        uid = userCred.user.uid;
        userObj = userCred.user;
      }
    } catch (authErr) {
      console.warn('Firebase signInAnonymously skipped, using local demo guest session:', authErr);
    }

    let prof: UserProfile | null = null;
    try {
      prof = await getUserProfile(uid);
      if (!prof) {
        prof = await createUserProfile(uid, '', name, username, photoURL);
      }
    } catch (e) {
      console.warn('Firestore guest profile skipped:', e);
    }

    if (!prof) {
      prof = {
        uid,
        email: '',
        displayName: name,
        username: username,
        userTag: '#1000',
        photoURL: photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${username}`,
        bio: 'Demo Guest User on Connexa',
        status: 'online',
        lastSeen: serverTimestamp(),
        createdAt: serverTimestamp()
      };
    }

    // Persist demo guest session in localStorage so onAuthStateChanged doesn't bounce it back to login screen
    localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(prof));

    setCurrentUser(userObj);
    setUserProfile(prof);
    return prof;
  };

  const logout = async () => {
    if (currentUser?.uid) {
      await updateUserPresence(currentUser.uid, 'offline').catch(() => {});
    }
    localStorage.removeItem(DEMO_GUEST_KEY);
    try {
      await signOut(auth);
    } catch (e) {
      console.warn('SignOut warning:', e);
    }
    setCurrentUser(null);
    setUserProfile(null);
  };

  const refreshProfile = async () => {
    if (currentUser) {
      await fetchProfile(currentUser.uid);
    }
  };

  const updateProfile = async (updates: Partial<UserProfile>) => {
    if (currentUser) {
      // 1. Persist to Firestore and local accounts storage
      const savedProfile = await updateUserProfile(currentUser.uid, updates);
      
      const updated = savedProfile || { ...userProfile, ...updates, uid: currentUser.uid } as UserProfile;
      setUserProfile(updated);
      saveLocalRegisteredAccount(updated);

      // 2. Also update Firebase Auth profile metadata if user is standard email/password user
      if (currentUser && !currentUser.isAnonymous) {
        try {
          const authUpdates: { displayName?: string; photoURL?: string } = {};
          if (updates.displayName) authUpdates.displayName = updates.displayName;
          if (updates.photoURL) authUpdates.photoURL = updates.photoURL;
          if (Object.keys(authUpdates).length > 0) {
            await updateAuthProfile(currentUser, authUpdates);
          }
        } catch (authProfErr) {
          console.warn('Firebase Auth updateProfile skipped:', authProfErr);
        }
      }

      // 3. Persist demo guest session in localStorage if active
      if (localStorage.getItem(DEMO_GUEST_KEY)) {
        localStorage.setItem(DEMO_GUEST_KEY, JSON.stringify(updated));
      }
    }
  };

  const deleteAccount = async () => {
    const uidToDelete = currentUser?.uid || userProfile?.uid;
    if (uidToDelete) {
      try {
        await deleteUserProfile(uidToDelete);
      } catch (e) {
        console.warn('deleteUserProfile error:', e);
      }
    }

    if (currentUser && !currentUser.isAnonymous) {
      try {
        await currentUser.delete();
      } catch (authDelErr) {
        console.warn('Firebase Auth user delete warning:', authDelErr);
      }
    }

    localStorage.removeItem(DEMO_GUEST_KEY);
    localStorage.removeItem('connexa_last_uid');
    try {
      await signOut(auth);
    } catch (e) {
      // ignore
    }
    setCurrentUser(null);
    setUserProfile(null);
  };

  return (
    <AuthContext.Provider value={{
      currentUser,
      userProfile,
      loading,
      registerWithEmail,
      loginWithEmail,
      loginGuest,
      logout,
      refreshProfile,
      updateProfile,
      deleteAccount
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
