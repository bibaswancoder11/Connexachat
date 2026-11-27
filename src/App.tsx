import React, { useState, useEffect, useRef } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AvatarPreviewProvider } from './context/AvatarPreviewContext';
import { AuthModal } from './components/AuthModal';
import { NavigationHeader } from './components/NavigationHeader';
import { ChatListSidebar } from './components/ChatListSidebar';
import { ChatView } from './components/ChatView';
import { SearchUsersView } from './components/SearchUsersView';
import { FriendRequestsView } from './components/FriendRequestsView';
import { CreateGroupModal } from './components/CreateGroupModal';
import { NotificationToast, ToastNotificationData } from './components/NotificationToast';
import { ChatRoom, FriendRequest, UserProfile } from './types';
import { subscribeToUserChats, getOrCreateChat } from './services/chatService';
import { subscribeToIncomingRequests, subscribeToOutgoingRequests, subscribeToFriends, checkIsFriend, sendFriendRequest } from './services/friendService';
import { requestNotificationPermission, sendWebNotification, playNotificationChime, initServiceWorker, onNotificationAction } from './services/notificationService';
import { MessageSquare, UserPlus, PlusCircle, AlertTriangle, RefreshCw, X } from 'lucide-react';
import { ConnexaLogo } from './components/ConnexaLogo';
import { UniversalShareModal, UniversalSharePayload } from './components/UniversalShareModal';
import { initShareTargetListener, subscribeToUniversalShareIntents } from './utils/apkIntentHandler';
import { releasePreparedMediaSource } from './services/mediaStorageService';
import {
  subscribeFirestoreQuotaStatus,
  checkFirestoreQuotaStatus
} from './utils/firestoreQuotaGuard';
import { IncomingCallBanner } from './components/IncomingCallBanner';
import { CallModal } from './components/CallModal';
import { CallSession, CallType } from './types';
import { 
  initiateCall, 
  subscribeToIncomingCalls, 
  rejectCallSession, 
  logCallInChat 
} from './services/callService';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';

const ConnexaApp: React.FC = () => {
  const { currentUser, userProfile, loading } = useAuth();

  const [activeTab, setActiveTab] = useState<'chats' | 'search' | 'requests'>('chats');
  const [activeChatId, setActiveChatId] = useState<string | null>(null);

  const [chats, setChats] = useState<ChatRoom[]>([]);
  const [incomingRequests, setIncomingRequests] = useState<FriendRequest[]>([]);
  const [outgoingRequests, setOutgoingRequests] = useState<FriendRequest[]>([]);
  const [friends, setFriends] = useState<UserProfile[]>([]);

  const [showCreateGroupModal, setShowCreateGroupModal] = useState(false);
  const [universalSharePayload, setUniversalSharePayload] = useState<UniversalSharePayload | null>(null);
  const [toastNotification, setToastNotification] = useState<ToastNotificationData | null>(null);
  const [isQuotaExhausted, setIsQuotaExhausted] = useState(false);
  const [quotaBannerDismissed, setQuotaBannerDismissed] = useState(false);
  const [isCheckingQuota, setIsCheckingQuota] = useState(false);

  // Calling States (HD Voice & Video Calls)
  const [incomingCall, setIncomingCall] = useState<CallSession | null>(null);
  const [activeCallSession, setActiveCallSession] = useState<CallSession | null>(null);
  const [isCallInitiator, setIsCallInitiator] = useState<boolean>(false);

  // Keep track of previous states and notified IDs to trigger notifications reliably without duplicates
  const prevChatsMapRef = useRef<Map<string, ChatRoom>>(new Map());
  const isFirstChatsLoadRef = useRef<boolean>(true);
  const notifiedMessageKeysRef = useRef<Set<string>>(new Set());

  const knownOutgoingUidsRef = useRef<Set<string>>(new Set());
  const knownFriendUidsRef = useRef<Set<string> | null>(null);
  const knownIncomingReqIdsRef = useRef<Set<string> | null>(null);

  // Keep refs for active modals to handle mobile back button cancellation
  const universalSharePayloadRef = useRef(universalSharePayload);
  universalSharePayloadRef.current = universalSharePayload;

  const showCreateGroupModalRef = useRef(showCreateGroupModal);
  showCreateGroupModalRef.current = showCreateGroupModal;

  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;

  // Mobile / Android Hardware Back Button listener to cancel modals or screens
  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      let removeListener: (() => void) | null = null;
      CapApp.addListener('backButton', ({ canGoBack }) => {
        // 1. If universal share modal is open, cancel it and release any temp/chunked media sources
        if (universalSharePayloadRef.current) {
          universalSharePayloadRef.current.items.forEach((item) => {
            releasePreparedMediaSource(item.preparedSource);
          });
          setUniversalSharePayload(null);
          return;
        }
        // 2. If create group modal is open, cancel it
        if (showCreateGroupModalRef.current) {
          setShowCreateGroupModal(false);
          return;
        }
        // 3. If active chat is open on mobile screen, go back to chats list
        if (activeChatIdRef.current) {
          setActiveChatId(null);
          return;
        }
        if (canGoBack) {
          window.history.back();
        } else {
          CapApp.exitApp();
        }
      }).then(handle => {
        removeListener = () => handle.remove();
      });

      return () => {
        if (removeListener) removeListener();
      };
    }
  }, []);

  // Always initialize Service Worker & Universal Share Target listeners unconditionally on mount
  useEffect(() => {
    initServiceWorker();
    initShareTargetListener();

    // Unified WhatsApp-style Share Listener (Links, Documents, Photos, Videos, Audio, Text)
    const unsubUniversal = subscribeToUniversalShareIntents((payload) => {
      if (payload) {
        setUniversalSharePayload(payload);
      }
    });

    const unsubQuota = subscribeFirestoreQuotaStatus((exhausted) => {
      setIsQuotaExhausted(exhausted);
      if (!exhausted) {
        setQuotaBannerDismissed(false);
      }
    });

    return () => {
      unsubUniversal();
      unsubQuota();
    };
  }, []);

  // Ask for Push Notification permission & register FCM & Web Push on login
  useEffect(() => {
    if (currentUser) {
      // requestNotificationPermission handles Android runtime permission sequentially and initializes push tokens once granted
      requestNotificationPermission(currentUser.uid).catch(() => {});

      // Check if launched via notification click query parameter ?chatId=...
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const urlChatId = urlParams.get('chatId');
        if (urlChatId) {
          setActiveChatId(urlChatId);
          setActiveTab('chats');
        }
      } catch (e) {
        // ignore
      }

      try {
        localStorage.setItem('connexa_last_uid', currentUser.uid);
      } catch (e) {
        // ignore
      }

      // Handle native notification click events (when user taps Android status bar notification)
      const unsubNativeNotif = onNotificationAction((payload) => {
        if (payload?.chatId) {
          setActiveChatId(payload.chatId);
          setActiveTab('chats');
        } else if (payload?.friendUid) {
          handleDirectChat(payload.friendUid);
        } else if (payload?.tab) {
          setActiveTab(payload.tab as any);
        }
      });

      // Handle notification clicks forwarded from Service Worker (Web / PWA)
      let handleSwMessage: ((event: MessageEvent) => void) | null = null;
      if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
        handleSwMessage = (event: MessageEvent) => {
          if (event.data?.type === 'NOTIFICATION_CLICK') {
            const payload = event.data.payload;
            if (payload?.chatId) {
              setActiveChatId(payload.chatId);
              setActiveTab('chats');
            } else if (payload?.tab) {
              setActiveTab(payload.tab);
            }
          }
        };

        navigator.serviceWorker.addEventListener('message', handleSwMessage);
      }

      return () => {
        unsubNativeNotif();
        if (handleSwMessage && 'serviceWorker' in navigator) {
          navigator.serviceWorker.removeEventListener('message', handleSwMessage);
        }
      };
    }
  }, [currentUser]);

  // Listen for real-time incoming WebRTC calls for the logged-in user
  useEffect(() => {
    if (!currentUser?.uid) return;

    const unsubCalls = subscribeToIncomingCalls(currentUser.uid, (call) => {
      // If user is already on an active call, ignore new incoming call
      if (activeCallSession) return;
      setIncomingCall(call);
    });

    return () => {
      unsubCalls();
    };
  }, [currentUser?.uid, activeCallSession]);

  // Update Browser Document Title badge with unread messages + requests count
  useEffect(() => {
    if (!currentUser) {
      document.title = 'Connexa Messenger';
      return;
    }

    const totalUnreadChats = chats.reduce((sum, chat) => {
      const count = chat.unreadCounts?.[currentUser.uid] || 0;
      return sum + count;
    }, 0);

    const totalUnread = totalUnreadChats + incomingRequests.length;

    if (totalUnread > 0) {
      document.title = `(${totalUnread}) Connexa Messenger`;
    } else {
      document.title = 'Connexa Messenger';
    }
  }, [chats, incomingRequests, currentUser]);

  // Subscriptions when user is logged in
  useEffect(() => {
    if (!currentUser || !userProfile) return;

    // 1. Real-time chats subscription & new incoming message notifications
    const unsubscribeChats = subscribeToUserChats(currentUser.uid, (chatList) => {
      if (isFirstChatsLoadRef.current) {
        // Seed initial chat state without triggering stale notifications on first load
        chatList.forEach((chat) => {
          prevChatsMapRef.current.set(chat.id, chat);
          if (chat.lastMessageSenderId && chat.lastMessage) {
            const timeVal = chat.lastMessageTime?.toMillis ? chat.lastMessageTime.toMillis() : (chat.lastMessageTime?.seconds ? chat.lastMessageTime.seconds * 1000 : 0);
            notifiedMessageKeysRef.current.add(`${chat.id}_${chat.lastMessageSenderId}_${timeVal}_${chat.lastMessage}`);
          }
        });
        isFirstChatsLoadRef.current = false;
      } else {
        // Check for new messages arriving in real time
        chatList.forEach((chat) => {
          const prevChat = prevChatsMapRef.current.get(chat.id);
          const unread = chat.unreadCounts?.[currentUser.uid] || 0;
          const prevUnread = prevChat?.unreadCounts?.[currentUser.uid] || 0;

          const hasLastMessage = Boolean(chat.lastMessage && chat.lastMessageSenderId);
          const isFromOtherUser = chat.lastMessageSenderId !== currentUser.uid;

          if (hasLastMessage && isFromOtherUser) {
            const timeVal = chat.lastMessageTime?.toMillis 
              ? chat.lastMessageTime.toMillis() 
              : (chat.lastMessageTime?.seconds 
                  ? chat.lastMessageTime.seconds * 1000 
                  : (chat.updatedAt?.toMillis ? chat.updatedAt.toMillis() : Date.now()));

            const msgKey = `${chat.id}_${chat.lastMessageSenderId}_${timeVal}_${chat.lastMessage}`;

            const isNewContent = !prevChat || prevChat.lastMessage !== chat.lastMessage || unread > prevUnread || prevChat.lastMessageSenderId !== chat.lastMessageSenderId;

            if (isNewContent && !notifiedMessageKeysRef.current.has(msgKey)) {
              notifiedMessageKeysRef.current.add(msgKey);

              // Check if user is currently looking at this active chat with window in focus
              const isViewingActiveChat = activeChatId === chat.id && activeTab === 'chats' && typeof document !== 'undefined' && !document.hidden;

              if (!isViewingActiveChat) {
                const senderName = chat.isGroup 
                  ? (chat.groupName || 'Group Chat') 
                  : (chat.otherUser?.displayName || 'Friend');

                const avatar = chat.isGroup ? chat.groupAvatar : chat.otherUser?.photoURL;
                const notifTitle = chat.isGroup ? `💬 ${chat.groupName}` : `💬 ${senderName}`;
                const notifBody = chat.lastMessage || 'Sent a new message';

                // Send System Web / Service Worker / Native Android Notification
                sendWebNotification(
                  notifTitle,
                  notifBody,
                  avatar,
                  () => {
                    setActiveChatId(chat.id);
                    setActiveTab('chats');
                  },
                  { chatId: chat.id, tab: 'chats' },
                  'connexa_messages_channel'
                );

                // Play audio chime
                playNotificationChime(chat.isGroup ? 'group' : 'message');

                // Trigger floating In-App Toast
                setToastNotification({
                  id: `${chat.id}_${Date.now()}`,
                  type: 'message',
                  title: notifTitle,
                  body: notifBody,
                  avatar: avatar,
                  chatId: chat.id,
                  actionLabel: 'Open Chat',
                  onAction: () => {
                    setActiveChatId(chat.id);
                    setActiveTab('chats');
                  }
                });
              }
            }
          }

          prevChatsMapRef.current.set(chat.id, chat);
        });
      }

      setChats(chatList);
    });

    // 2. Incoming friend requests subscription
    const unsubscribeIncoming = subscribeToIncomingRequests(currentUser.uid, (requests) => {
      const pendingReqs = requests.filter(r => r.status === 'pending');
      const currentReqIds = new Set(pendingReqs.map(r => r.id));

      if (knownIncomingReqIdsRef.current !== null) {
        // Find newly arrived incoming requests
        const newlyArrived = pendingReqs.filter(r => !knownIncomingReqIdsRef.current?.has(r.id));
        if (newlyArrived.length > 0) {
          const latest = newlyArrived[0];
          const reqTitle = 'New Friend Request 🤝';
          const reqBody = `${latest.fromDisplayName || 'Someone'} sent you a friend request on Connexa!`;

          // Send System Web / Service Worker / Native Android Notification
          sendWebNotification(
            reqTitle,
            reqBody,
            latest.fromPhotoURL,
            () => {
              setActiveTab('requests');
            },
            { tab: 'requests' },
            'connexa_requests_channel'
          );

          // Play audio chime
          playNotificationChime('request');

          // Trigger floating In-App Toast
          setToastNotification({
            id: `req_${latest.id}_${Date.now()}`,
            type: 'request',
            title: reqTitle,
            body: reqBody,
            avatar: latest.fromPhotoURL,
            actionLabel: 'View Requests',
            onAction: () => {
              setActiveTab('requests');
            }
          });
        }
      }

      knownIncomingReqIdsRef.current = currentReqIds;
      setIncomingRequests(pendingReqs);
    });

    // 3. Outgoing friend requests subscription
    const unsubscribeOutgoing = subscribeToOutgoingRequests(currentUser.uid, (requests) => {
      const pending = requests.filter(r => r.status === 'pending');
      knownOutgoingUidsRef.current = new Set(pending.map(r => r.toUid));
      setOutgoingRequests(pending);
    });

    // 4. Friends list subscription & Friend Request Acceptance notifications
    const unsubscribeFriendsList = subscribeToFriends(currentUser.uid, (friendProfiles) => {
      const currentFriendUids = new Set(friendProfiles.map(p => p.uid));

      if (knownFriendUidsRef.current !== null) {
        // Detect newly added friends (e.g. someone accepted a friend request I sent)
        const newlyAddedFriends = friendProfiles.filter(p => !knownFriendUidsRef.current?.has(p.uid));

        newlyAddedFriends.forEach((newFriend) => {
          const notifTitle = 'Friend Request Accepted! 🎉';
          const notifBody = `${newFriend.displayName} (@${newFriend.username}) accepted your friend request! You can now start chatting.`;

          // Send System Web / Service Worker / Native Android Notification
          sendWebNotification(
            notifTitle,
            notifBody,
            newFriend.photoURL,
            () => {
              handleDirectChat(newFriend.uid);
            },
            { friendUid: newFriend.uid, tab: 'chats' },
            'connexa_requests_channel'
          );

          // Play celebratory sound chime
          playNotificationChime('accepted');

          // Trigger floating In-App Toast
          setToastNotification({
            id: `accepted_${newFriend.uid}_${Date.now()}`,
            type: 'friend_accepted',
            title: notifTitle,
            body: `${newFriend.displayName} accepted your friend request!`,
            avatar: newFriend.photoURL,
            actionLabel: 'Start Chatting',
            onAction: () => {
              handleDirectChat(newFriend.uid);
            }
          });
        });
      }

      knownFriendUidsRef.current = currentFriendUids;
      setFriends(friendProfiles);
    });

    return () => {
      unsubscribeChats();
      unsubscribeIncoming();
      unsubscribeOutgoing();
      unsubscribeFriendsList();
    };
  }, [currentUser, userProfile, activeChatId, activeTab]);

  if (loading) {
    return (
      <div className="min-h-screen w-full bg-slate-900 flex flex-col items-center justify-center p-4 text-white">
        <div className="mb-4 animate-bounce">
          <ConnexaLogo size={64} className="ring-4 ring-blue-500/20 rounded-2xl shadow-xl" />
        </div>
        <h2 className="text-xl font-bold tracking-tight">Connexa</h2>
        <p className="text-xs text-slate-400 mt-1">Initializing secure messenger...</p>
      </div>
    );
  }

  if (!currentUser || !userProfile) {
    return <AuthModal />;
  }

  const handleDirectChat = async (targetUid: string) => {
    if (!userProfile) return;
    try {
      const isAlreadyFriend =
        friends.some(f => f.uid === targetUid) ||
        (await checkIsFriend(userProfile.uid, targetUid));

      if (!isAlreadyFriend) {
        setToastNotification({
          id: `friends_only_${Date.now()}`,
          type: 'system',
          title: 'Friends Only',
          body: 'Send a friend request first—direct messaging is only available between accepted friends.'
        });
        return;
      }

      const chatId = await getOrCreateChat(userProfile.uid, targetUid);
      setActiveChatId(chatId);
      setActiveTab('chats');
    } catch (err: any) {
      console.warn('Failed to open chat with user:', err);
      setToastNotification({
        id: `chat_err_${Date.now()}`,
        type: 'system',
        title: 'Cannot Open Chat',
        body: err?.message || 'Direct messaging is only available between accepted friends.'
      });
    }
  };

  // Initiate HD Voice or Video Call
  const handleStartCall = async (chat: ChatRoom, type: CallType) => {
    if (!userProfile) return;
    if (chat.isGroup) {
      setToastNotification({
        id: `call_grp_${Date.now()}`,
        title: 'Group Calling',
        body: 'Group calling will be available soon. You can start HD 1-on-1 voice and video calls with any friend.',
        type: 'system'
      });
      return;
    }
    if (!chat.otherUser) {
      setToastNotification({
        id: `call_alert_${Date.now()}`,
        title: 'Call Alert',
        body: 'Recipient user profile is unavailable.',
        type: 'system'
      });
      return;
    }
    const isFriendForCall =
      friends.some(f => f.uid === chat.otherUser?.uid) ||
      (await checkIsFriend(userProfile.uid, chat.otherUser.uid));
    if (!isFriendForCall) {
      setToastNotification({
        id: `call_friend_${Date.now()}`,
        title: 'Friends Only',
        body: 'Voice and video calling is only available between accepted friends.',
        type: 'system'
      });
      return;
    }
    if (activeCallSession) {
      setToastNotification({
        id: `call_active_${Date.now()}`,
        title: 'Active Call',
        body: 'You are already on an active call.',
        type: 'system'
      });
      return;
    }

    try {
      const callId = await initiateCall({
        chatId: chat.id,
        type,
        callerProfile: userProfile,
        recipientProfile: chat.otherUser
      });

      setActiveCallSession({
        id: callId,
        chatId: chat.id,
        type,
        callerUid: userProfile.uid,
        callerName: userProfile.displayName || userProfile.username,
        callerAvatar: userProfile.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${userProfile.uid}`,
        recipientUid: chat.otherUser.uid,
        recipientName: chat.otherUser.displayName || chat.otherUser.username,
        recipientAvatar: chat.otherUser.photoURL || `https://api.dicebear.com/7.x/bottts/svg?seed=${chat.otherUser.uid}`,
        status: 'ringing',
        createdAt: Date.now()
      });
      setIsCallInitiator(true);
    } catch (err: any) {
      console.warn('Call initiation error:', err);
      setToastNotification({
        id: `call_init_err_${Date.now()}`,
        title: 'Call Initialization',
        body: err?.message || 'Could not initiate call. Please ensure microphone permissions are allowed.',
        type: 'system'
      });
    }
  };

  const handleAcceptCall = (call: CallSession) => {
    setIncomingCall(null);
    setActiveCallSession(call);
    setIsCallInitiator(false);
  };

  const handleDeclineCall = async (call: CallSession) => {
    setIncomingCall(null);
    try {
      await rejectCallSession(call.id);
      await logCallInChat(call.chatId, call, 'rejected', 0);
    } catch (e) {
      console.warn('Error declining call:', e);
    }
  };

  const activeChat = chats.find(c => c.id === activeChatId);

  return (
    <AvatarPreviewProvider
      friends={friends}
      incomingRequests={incomingRequests}
      outgoingRequests={outgoingRequests}
      onOpenDirectChat={handleDirectChat}
      onSendFriendRequest={async (targetUser) => {
        await sendFriendRequest(userProfile, targetUser);
      }}
      onNavigateToRequests={() => setActiveTab('requests')}
    >
      <div className="flex flex-col h-screen w-full bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans overflow-hidden">
        
        {/* Top Navigation */}
        <NavigationHeader
          activeTab={activeTab}
          onNavigateTab={setActiveTab}
          unreadRequestsCount={incomingRequests.length}
        />

        {/* Daily Free-Tier Database Write Quota Banner */}
        {isQuotaExhausted && !quotaBannerDismissed && (
          <div className="bg-amber-50 dark:bg-amber-950/70 border-b border-amber-200 dark:border-amber-800/70 px-3 sm:px-5 py-2 flex items-center justify-between gap-3 text-xs text-amber-900 dark:text-amber-200 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="font-medium leading-snug">
                Daily free-tier Firestore write quota reached — Real-time Server Relay is active so messaging, calls &amp; 55MB media sharing continue seamlessly until Firestore quota resets tomorrow.
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isCheckingQuota}
                onClick={async () => {
                  setIsCheckingQuota(true);
                  try {
                    await checkFirestoreQuotaStatus(true);
                  } finally {
                    setIsCheckingQuota(false);
                  }
                }}
                className="px-2.5 py-1 rounded-lg bg-amber-200/70 hover:bg-amber-200 dark:bg-amber-900/70 dark:hover:bg-amber-900 text-amber-950 dark:text-amber-100 font-semibold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-60"
                title="Re-check database write quota"
              >
                <RefreshCw className={`w-3 h-3 ${isCheckingQuota ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Re-check</span>
              </button>
              <button
                type="button"
                onClick={() => setQuotaBannerDismissed(true)}
                className="p-1 rounded-lg hover:bg-amber-200/60 dark:hover:bg-amber-900/60 text-amber-700 dark:text-amber-300 transition-colors cursor-pointer"
                title="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace Layout */}
        <div className="flex-1 flex overflow-hidden">
          
          {/* Left Sidebar - Chat List & Controls */}
          <div className={`${
            activeTab === 'chats' && !activeChatId ? 'flex w-full md:w-80 lg:w-96' : 'hidden md:flex md:w-80 lg:w-96'
          } shrink-0 h-full flex-col`}>
            <ChatListSidebar
              chats={chats}
              activeChatId={activeChatId}
              onSelectChat={(id) => {
                setActiveChatId(id);
                setActiveTab('chats');
              }}
              onNavigateTab={setActiveTab}
              activeTab={activeTab}
              unreadRequestsCount={incomingRequests.length}
              onCreateGroupClick={() => setShowCreateGroupModal(true)}
            />
          </div>

          {/* Main Content Pane depending on Active Tab */}
          <div className={`${
            activeTab === 'chats' && !activeChatId ? 'hidden md:flex' : 'flex'
          } flex-1 flex-col h-full overflow-hidden bg-slate-50 dark:bg-slate-900`}>
            {activeTab === 'chats' && (
              activeChat ? (
                <ChatView
                  chat={activeChat}
                  friends={friends}
                  chats={chats}
                  onGroupLeft={() => {
                    setActiveChatId(null);
                  }}
                  onBackToChats={() => {
                    setActiveChatId(null);
                  }}
                  onStartCall={(type) => handleStartCall(activeChat, type)}
                />
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4">
                  <div className="p-5 bg-blue-100 dark:bg-slate-800 rounded-3xl text-blue-600 dark:text-blue-400 shadow-xs">
                    <MessageSquare className="w-10 h-10" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-xl font-bold text-slate-800 dark:text-white">
                      Select a conversation or create a group
                    </h3>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      Connexa lets you chat 1-on-1 with friends or create group chats with multiple friends!
                    </p>
                  </div>
                  <div className="flex gap-3">
                    <button
                      onClick={() => setShowCreateGroupModal(true)}
                      className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl text-xs flex items-center gap-2 shadow-md shadow-blue-600/20 transition-all"
                    >
                      <PlusCircle className="w-4 h-4" />
                      <span>Create Group Chat</span>
                    </button>
                    <button
                      onClick={() => setActiveTab('search')}
                      className="px-4 py-2.5 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 font-semibold rounded-xl text-xs flex items-center gap-2 transition-all"
                    >
                      <UserPlus className="w-4 h-4 text-blue-500" />
                      <span>Find Friends</span>
                    </button>
                  </div>
                </div>
              )
            )}

            {activeTab === 'search' && (
              <SearchUsersView
                friends={friends}
                incomingRequests={incomingRequests}
                outgoingRequests={outgoingRequests}
                onSelectChat={(chatId) => {
                  setActiveChatId(chatId);
                  setActiveTab('chats');
                }}
                onBackToChats={() => {
                  setActiveTab('chats');
                  setActiveChatId(null);
                }}
              />
            )}

            {activeTab === 'requests' && (
              <FriendRequestsView
                incomingRequests={incomingRequests}
                outgoingRequests={outgoingRequests}
                friends={friends}
                onSelectChat={(chatId) => {
                  setActiveChatId(chatId);
                  setActiveTab('chats');
                }}
                onBackToChats={() => {
                  setActiveTab('chats');
                  setActiveChatId(null);
                }}
              />
            )}
          </div>
        </div>

        {/* Create Group Modal */}
        {showCreateGroupModal && (
          <CreateGroupModal
            currentUserProfile={userProfile}
            friends={friends}
            onClose={() => setShowCreateGroupModal(false)}
            onGroupCreated={(newChatId) => {
              setActiveChatId(newChatId);
              setActiveTab('chats');
            }}
          />
        )}

        {/* WhatsApp-Style Universal Multi-Recipient Share Target Modal (Links, Documents, Photos, Videos, Text) */}
        {universalSharePayload && userProfile && (
          <UniversalShareModal
            currentUser={userProfile}
            friends={friends}
            chats={chats}
            payload={universalSharePayload}
            onClose={() => setUniversalSharePayload(null)}
            onSuccess={(chatIds) => {
              setUniversalSharePayload(null);
              setToastNotification({
                id: Date.now().toString(),
                type: 'system',
                title: 'Sent Successfully',
                body: `Shared to ${chatIds.length} conversation${chatIds.length > 1 ? 's' : ''}`
              });
              if (chatIds && chatIds.length === 1) {
                setActiveChatId(chatIds[0]);
                setActiveTab('chats');
              }
            }}
          />
        )}

        {/* Real-time In-App Floating Toast Notification Banner */}
        <NotificationToast
          toast={toastNotification}
          onClose={() => setToastNotification(null)}
        />

        {/* Incoming Call Overlay (WhatsApp style ringing banner) */}
        {incomingCall && (
          <IncomingCallBanner
            call={incomingCall}
            onAccept={handleAcceptCall}
            onDecline={handleDeclineCall}
          />
        )}

        {/* Active Fullscreen/Floating WebRTC Call Modal */}
        {activeCallSession && userProfile && (
          <CallModal
            call={activeCallSession}
            currentUser={userProfile}
            isInitiator={isCallInitiator}
            onClose={() => setActiveCallSession(null)}
          />
        )}
      </div>
    </AvatarPreviewProvider>
  );
};

export default function App() {
  return (
    <AuthProvider>
      <ConnexaApp />
    </AuthProvider>
  );
}

