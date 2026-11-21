export const SCROLL_UP_THRESHOLD_PX = 220;
export const BOTTOM_LOCK_THRESHOLD_PX = 24;

export interface ChatScrollSnapshot {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ChatActivitySnapshot {
  messageCount: number;
  streamLen: number;
}

export interface ChatScrollTrackerState {
  lastScrollTop: number;
  userDetached: boolean;
  isProgrammaticScroll: boolean;
  isScrolledUp: boolean;
  hasUnreadBelow: boolean;
  seenActivity: ChatActivitySnapshot;
}

export function createInitialChatScrollState(
  activity: ChatActivitySnapshot = { messageCount: 0, streamLen: 0 }
): ChatScrollTrackerState {
  return {
    lastScrollTop: 0,
    userDetached: false,
    isProgrammaticScroll: false,
    isScrolledUp: false,
    hasUnreadBelow: false,
    seenActivity: { ...activity },
  };
}

export function getDistanceFromBottom(dom: ChatScrollSnapshot): number {
  return Math.max(0, dom.scrollHeight - dom.scrollTop - dom.clientHeight);
}

/** Reduce a DOM scroll event into button visibility and detach tracking state. */
export function reduceChatScrollEvent(
  prev: ChatScrollTrackerState,
  dom: ChatScrollSnapshot,
  activity: ChatActivitySnapshot
): ChatScrollTrackerState {
  const distanceFromBottom = getDistanceFromBottom(dom);
  const scrolledUpward = dom.scrollTop < prev.lastScrollTop - 1;

  if (prev.isProgrammaticScroll && !scrolledUpward) {
    const reachedBottom = distanceFromBottom <= BOTTOM_LOCK_THRESHOLD_PX;
    return {
      lastScrollTop: dom.scrollTop,
      userDetached: false,
      isProgrammaticScroll: !reachedBottom,
      isScrolledUp: false,
      hasUnreadBelow: false,
      seenActivity: { ...activity },
    };
  }

  let userDetached = prev.userDetached;
  if (distanceFromBottom <= BOTTOM_LOCK_THRESHOLD_PX) {
    userDetached = false;
  } else if (scrolledUpward) {
    userDetached = true;
  }

  const isScrolledUp =
    userDetached && distanceFromBottom > SCROLL_UP_THRESHOLD_PX;

  return {
    lastScrollTop: dom.scrollTop,
    userDetached,
    isProgrammaticScroll: false,
    isScrolledUp,
    hasUnreadBelow: isScrolledUp ? prev.hasUnreadBelow : false,
    seenActivity: isScrolledUp ? prev.seenActivity : { ...activity },
  };
}

/** Update unread-below indicator when messages or stream text grow. */
export function reduceChatActivityUpdate(
  prev: ChatScrollTrackerState,
  dom: ChatScrollSnapshot | null,
  activity: ChatActivitySnapshot
): ChatScrollTrackerState {
  if (!dom || prev.isProgrammaticScroll || !prev.userDetached) {
    return {
      ...prev,
      isScrolledUp: false,
      hasUnreadBelow: false,
      seenActivity: { ...activity },
    };
  }

  const isScrolledUp = getDistanceFromBottom(dom) > SCROLL_UP_THRESHOLD_PX;
  if (!isScrolledUp) {
    return {
      ...prev,
      isScrolledUp: false,
      hasUnreadBelow: false,
      seenActivity: { ...activity },
    };
  }

  const hasNewActivity =
    activity.messageCount > prev.seenActivity.messageCount ||
    activity.streamLen > prev.seenActivity.streamLen;

  return {
    ...prev,
    isScrolledUp: true,
    hasUnreadBelow: prev.hasUnreadBelow || hasNewActivity,
    seenActivity: { ...activity },
  };
}
