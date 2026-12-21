// ============================================================================
// utils/communityEvents.js — Instant Long-Poll Event Bus for Communities
// ============================================================================
// Delivers real-time community posts, deletions, join requests, and membership
// updates over standard JSON HTTP long-polling (proxy/Cloudflare/Nginx safe).
// ============================================================================

const communities = new Map();
let nextSeq = 1;
const MAX_RECENT_EVENTS = 50;

function getCommunityChannel(communityId) {
  const key = String(communityId);
  let channel = communities.get(key);
  if (!channel) {
    channel = { waiters: new Set(), recentEvents: [] };
    communities.set(key, channel);
  }
  return channel;
}

function isEligible(event, subscriber) {
  if (event.targetUserId && String(event.targetUserId) !== String(subscriber.userId)) return false;
  if (event.adminOnly && !subscriber.isAdmin) return false;
  if (event.requireMembership && !subscriber.isMember) return false;
  return true;
}

function cleanupChannelIfIdle(key, channel) {
  if (channel.waiters.size === 0 && channel.recentEvents.length === 0) {
    communities.delete(key);
  }
}

export function getLatestCommunitySeq() {
  return nextSeq - 1;
}

/**
 * Returns missed eligible events with seq > sinceSeq.
 */
export function getCommunityEventsSince(communityId, sinceSeq, subscriber) {
  const channel = communities.get(String(communityId));
  if (!channel || sinceSeq <= 0) return [];
  return channel.recentEvents
    .filter(ev => ev.seq > sinceSeq && isEligible(ev, subscriber))
    .map(({ seq, eventName, payload }) => ({ seq, event: eventName, data: payload }));
}

/**
 * Registers a long-poll waiter and returns a cleanup function.
 */
export function addCommunityWaiter(communityId, waiter) {
  const key = String(communityId);
  const channel = getCommunityChannel(key);
  channel.waiters.add(waiter);

  return () => {
    clearTimeout(waiter.timer);
    channel.waiters.delete(waiter);
    cleanupChannelIfIdle(key, channel);
  };
}

/**
 * Updates cached membership/admin flags on waiting clients for a user.
 */
export function updateSubscriberMembership(communityId, userId, updates) {
  const channel = communities.get(String(communityId));
  if (!channel) return;
  const targetId = String(userId);
  for (const waiter of channel.waiters) {
    if (String(waiter.userId) === targetId) {
      if (updates.isMember !== undefined) waiter.isMember = updates.isMember;
      if (updates.isAdmin !== undefined) waiter.isAdmin = updates.isAdmin;
    }
  }
}

/**
 * Records an event and immediately resolves all eligible waiting long-polls.
 */
export function emitCommunityEvent(communityId, eventName, payload, options = {}) {
  const key = String(communityId);
  const channel = getCommunityChannel(key);
  const seq = nextSeq++;
  const entry = {
    seq,
    eventName,
    payload,
    requireMembership: !!options.requireMembership,
    adminOnly: !!options.adminOnly,
    targetUserId: options.targetUserId || null,
  };

  channel.recentEvents.push(entry);
  if (channel.recentEvents.length > MAX_RECENT_EVENTS) {
    channel.recentEvents.shift();
  }

  for (const waiter of Array.from(channel.waiters)) {
    if (!isEligible(entry, waiter)) continue;
    waiter.resolve([{ seq, event: eventName, data: payload }], seq);
  }
}
