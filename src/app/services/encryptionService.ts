// ─── End-to-End Encryption Service (E2EE) ───────────────────────────────────
// Client-side AES-256-GCM encryption & decryption using the Web Crypto API.
// Compatible with mobile-abstracts (`encryptionService.ts`):
//   - Key derivation: HKDF (SHA-256) with salt 'abstracts-community-v1-salt'
//     and info 'community-room-key' -> 256-bit AES-GCM key per community ID.
//   - Wire format: E2EE:v1:aes-gcm:<12-byte-nonce-hex>:<ciphertext+tag-hex>
// ──────────────────────────────────────────────────────────────────────────────

const E2EE_COMMUNITY_PREFIX = 'E2EE:v1:aes-gcm:';
const E2EE_DM_PREFIX = 'E2EE:v1:dm:';
const ROOM_KEY_STORAGE_PREFIX = '@e2ee_room_key_';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const SALT_COMMUNITY = textEncoder.encode('abstracts-community-v1-salt');
const INFO_COMMUNITY = textEncoder.encode('community-room-key');

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable. Use HTTPS or localhost.');
  }
  return subtle;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Invalid hex payload');
  }
  const buffer = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

class EncryptionService {
  private roomKeyCache = new Map<string, CryptoKey>();

  /**
   * Checks whether a message payload uses the E2EE wire prefix.
   */
  isEncrypted(text?: string | null): boolean {
    if (!text || typeof text !== 'string') return false;
    return text.startsWith(E2EE_COMMUNITY_PREFIX) || text.startsWith(E2EE_DM_PREFIX);
  }

  /**
   * Derives (or retrieves from cache/storage) the 256-bit AES-GCM room key
   * for a given community ID using HKDF-SHA256, matching the mobile client.
   */
  async getCommunityRoomKey(communityId: string): Promise<CryptoKey> {
    const safeId = String(communityId || 'default-room');
    const cached = this.roomKeyCache.get(safeId);
    if (cached) {
      return cached;
    }

    const subtle = getSubtleCrypto();

    // Check for an explicitly provisioned room key in localStorage
    try {
      const storedHex = globalThis.localStorage?.getItem(`${ROOM_KEY_STORAGE_PREFIX}${safeId}`);
      if (storedHex) {
        const rawKey = hexToBytes(storedHex);
        const imported = await subtle.importKey(
          'raw',
          rawKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
        this.roomKeyCache.set(safeId, imported);
        return imported;
      }
    } catch (err) {
      console.warn('[E2EE] Could not load stored room key, deriving via HKDF:', err);
    }

    const baseKey = await subtle.importKey(
      'raw',
      textEncoder.encode(safeId),
      'HKDF',
      false,
      ['deriveKey']
    );

    const derivedKey = await subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: SALT_COMMUNITY,
        info: INFO_COMMUNITY,
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    this.roomKeyCache.set(safeId, derivedKey);
    return derivedKey;
  }

  /**
   * Stores a custom 256-bit hex Room Key for a community.
   */
  async setCommunityRoomKey(communityId: string, keyHex: string): Promise<void> {
    const safeId = String(communityId || 'default-room');
    const rawKey = hexToBytes(keyHex);
    if (rawKey.length !== 32) {
      throw new Error('Room key must be 32 bytes (64 hex characters)');
    }

    const subtle = getSubtleCrypto();
    const imported = await subtle.importKey(
      'raw',
      rawKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    this.roomKeyCache.set(safeId, imported);
    try {
      globalThis.localStorage?.setItem(`${ROOM_KEY_STORAGE_PREFIX}${safeId}`, keyHex);
    } catch (err) {
      console.warn('[E2EE] Failed to persist room key to localStorage:', err);
    }
  }

  /**
   * Encrypts a community message using AES-256-GCM with a random 12-byte nonce.
   * Output format: E2EE:v1:aes-gcm:<nonceHex>:<ciphertextAndTagHex>
   */
  async encryptCommunityMessage(plainText: string, communityId: string): Promise<string> {
    if (!plainText || !plainText.trim()) return plainText;
    if (this.isEncrypted(plainText)) return plainText;

    try {
      const subtle = getSubtleCrypto();
      const key = await this.getCommunityRoomKey(communityId);
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const encoded = textEncoder.encode(plainText);

      const encryptedBuffer = await subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        key,
        encoded
      );

      return `${E2EE_COMMUNITY_PREFIX}${bytesToHex(nonce)}:${bytesToHex(new Uint8Array(encryptedBuffer))}`;
    } catch (err) {
      console.error('[E2EE] Encryption error:', err);
      throw new Error('Failed to encrypt community message');
    }
  }

  /**
   * Decrypts a community message encrypted by mobile or web clients.
   * Unencrypted legacy messages are returned as-is.
   */
  async decryptCommunityMessage(content: string, communityId: string): Promise<string> {
    if (!content || !content.startsWith(E2EE_COMMUNITY_PREFIX)) {
      return content;
    }

    try {
      const parts = content.slice(E2EE_COMMUNITY_PREFIX.length).split(':');
      if (parts.length !== 2) {
        return content;
      }

      const [nonceHex, ciphertextHex] = parts;
      const subtle = getSubtleCrypto();
      const key = await this.getCommunityRoomKey(communityId);
      const nonce = hexToBytes(nonceHex);
      const ciphertext = hexToBytes(ciphertextHex);

      const decryptedBuffer = await subtle.decrypt(
        { name: 'AES-GCM', iv: nonce },
        key,
        ciphertext
      );

      return textDecoder.decode(decryptedBuffer);
    } catch (err) {
      console.warn('[E2EE] Failed to decrypt community post:', err);
      return '🔒 [Encrypted Message - Unable to decrypt]';
    }
  }

  /**
   * Decrypts an array of community posts in place (non-mutating), marking decrypted posts with `isE2EE: true`.
   */
  async decryptCommunityPosts<T extends { content: string; community_id?: string }>(
    posts: T[],
    communityId: string
  ): Promise<(T & { isE2EE?: boolean })[]> {
    return Promise.all(
      posts.map(async (post) => {
        if (!this.isEncrypted(post.content)) {
          return post;
        }
        const targetRoomId = post.community_id || communityId;
        const decrypted = await this.decryptCommunityMessage(post.content, targetRoomId);
        return { ...post, content: decrypted, isE2EE: true };
      })
    );
  }
}

export const encryptionService = new EncryptionService();
export default encryptionService;
