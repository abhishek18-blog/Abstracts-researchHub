// ============================================================================
// utils/redisClient.js — Optional Redis Connection & Pub/Sub Helper
// ============================================================================
// Activated only when REDIS_URL is set (e.g. redis://127.0.0.1:6379 on bare metal).
// When REDIS_URL is unset or Redis is unreachable, callers fall back cleanly
// to single-process in-memory stores so Render/dev continue working unchanged.
// ============================================================================

import { createClient } from 'redis';

const REDIS_URL = process.env.REDIS_URL?.trim();
let client = null;
let connectPromise = null;
let lastErrorLog = 0;

function logRedisError(prefix, err) {
  const now = Date.now();
  if (now - lastErrorLog > 10000) {
    lastErrorLog = now;
    console.warn(`⚠️ ${prefix}:`, err?.message || err);
  }
}

export function isRedisEnabled() {
  return Boolean(REDIS_URL);
}

export function getRawRedisClient() {
  if (!REDIS_URL) return null;
  if (!client) {
    client = createClient({
      url: REDIS_URL,
      socket: {
        reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
      },
    });
    client.on('error', (err) => logRedisError('Redis client error', err));
  }
  return client;
}

export async function initializeRedis() {
  const c = getRawRedisClient();
  if (!c) return false;
  if (c.isReady) return true;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    try {
      if (!c.isOpen) {
        await c.connect();
      }
      console.log('✅ Redis connected at', REDIS_URL.replace(/:([^:@]{2,})@/, ':***@'));
      return true;
    } catch (err) {
      logRedisError('Redis connection failed (using in-memory fallback)', err);
      return false;
    } finally {
      connectPromise = null;
    }
  })();

  return connectPromise;
}

export function getRedisClient() {
  if (!client || !client.isReady) return null;
  return client;
}

export async function sendRedisCommand(...args) {
  const c = getRawRedisClient();
  if (!c) throw new Error('Redis is not configured');
  if (!c.isReady) {
    const ok = await initializeRedis();
    if (!ok || !c.isReady) {
      throw new Error('Redis client not ready');
    }
  }
  return c.sendCommand(args);
}

export async function createRedisSubscriber() {
  const base = getRawRedisClient();
  if (!base) return null;
  const sub = base.duplicate();
  sub.on('error', (err) => logRedisError('Redis subscriber error', err));
  try {
    await sub.connect();
    return sub;
  } catch (err) {
    logRedisError('Redis subscriber failed to connect', err);
    return null;
  }
}
