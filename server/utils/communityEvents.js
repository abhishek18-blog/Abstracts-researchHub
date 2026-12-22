// ============================================================================
// utils/communityEvents.js — Long-Poll Event Bus (Redis Pub/Sub + Local)
// ============================================================================
// Delivers real-time community posts, deletions, join requests, and membership
// updates over standard JSON HTTP long-polling. When REDIS_URL is configured,
// events sync across all PM2 cluster workers via Redis Pub/Sub.
// ============================================================================

import { createRedisSubscriber, getRedisClient } from './redisClient.js';

const COMMUNITY_EVENTS_CHANNEL = 'abstracts:community:events';
const COMMUNITY_SEQ_KEY = 'abstracts:community:seq';
const MAX_RECENT_EVENTS = 50;

const communities = new Map();
let nextLocalSeq = 1;
let latestKnownSeq = 0;
let subscriberInitialized = false;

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

function deliverLocally(communityId, eventName, payload, options = {}, forcedSeq = null) {
  const key = String(communityId);
  const channel = getCommunityChannel(key);
  const seq = typeof forcedSeq === 'number' ? forcedSeq : nextLocalSeq++;
  if (seq > latestKnownSeq) latestKnownSeq = seq;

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

export async function initializeCommunityEventBus() {
  if (subscriberInitialized) return;
  const sub = await createRedisSubscriber();
  if (!sub) return;

  subscriberInitialized = true;
  await sub.subscribe(COMMUNITY_EVENTS_CHANNEL, (raw) => {
    try {
      const msg = JSON.parse(raw);
      deliverLocally(msg.communityId, msg.eventName, msg.payload, msg.options, msg.seq);
    } catch (err) {
      console.warn('⚠️ Failed to process Redis community event:', err.message);
    }
  });
  console.log('✅ Community event bus subscribed to Redis Pub/Sub');
}

export function getLatestCommunitySeq() {
  return latestKnownSeq;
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
 * Emits a community event locally or across all workers via Redis Pub/Sub.
 */
export function emitCommunityEvent(communityId, eventName, payload, options = {}) {
  const redis = getRedisClient();
  if (redis && subscriberInitialized) {
    Promise.resolve()
      .then(async () => {
        const seq = await redis.incr(COMMUNITY_SEQ_KEY);
        await redis.publish(
          COMMUNITY_EVENTS_CHANNEL,
          JSON.stringify({ communityId, eventName, payload, options, seq })
        );
      })
      .catch((err) => {
        console.warn('⚠️ Redis community publish failed, falling back locally:', err.message);
        deliverLocally(communityId, eventName, payload, options);
      });
    return;
  }

  deliverLocally(communityId, eventName, payload, options);
}
