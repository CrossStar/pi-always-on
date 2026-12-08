// vendored from always-on 3e8e6ea13753 (packages/relay-protocol/src/crypto.ts); edit in the SDK, then re-sync.
// 不要在这里修改：先改 always-on SDK，再运行它的 scripts/vendor-into-engine.mjs，引擎提交 vendor/ 的更新（见 vendor/always-on/README.md）。
/**
 * End-to-end crypto shared by the hub (engine), client apps and tests. WebCrypto only, so the same
 * code runs in Node ≥ 22 and in iOS/Android WebViews.
 *
 * - Identity: ECDSA P-256. id = first 16 bytes of SHA-256(SPKI), hex.
 * - Key agreement: ECDH P-256 → HKDF-SHA256 → AES-256-GCM session key per (hub, device) pair.
 * - Envelope body: AES-GCM with a random 96-bit IV; AAD = "to|from|seq"; receivers reject seq ≤ last seen.
 * - Pairing: the QR code carries a one-time 32-byte secret K; the device's join message is AES-GCM(K, …);
 *   both sides show a 6-digit confirmation code derived from the ECDH secret and K.
 */

const subtle = globalThis.crypto.subtle;

/**
 * WebCrypto key type, taken from `crypto.subtle` itself so the package compiles both with the DOM lib (apps) and
 * with Node's types alone (the engine has no DOM lib, where the global `CryptoKey` type does not exist).
 */
export type CryptoKey = Awaited<ReturnType<typeof subtle.importKey>>;
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Domain-separation label inside every signature, key derivation and AAD. It is part of the wire format: changing it
 * breaks every existing pairing, so it keeps its historical value even though the framework is no longer called ao-desk.
 */
export const PROTOCOL = 'aodesk-relay-v1';

// ---------------------------------------------------------------------------
// encoding

export function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64(s: string): Uint8Array<ArrayBuffer> {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

// ---------------------------------------------------------------------------
// identities

export interface Identity {
  id: string;
  /** ECDSA P-256 public key, SPKI, base64url. */
  signPub: string;
  /** ECDH P-256 public key, SPKI, base64url. */
  dhPub: string;
  signKey: CryptoKey;
  dhKey: CryptoKey;
}

/** Serializable form for storage (the platform keystore on phones, a 0600 file on the hub). */
export interface StoredIdentity {
  signPub: string;
  dhPub: string;
  /** PKCS#8, base64url. */
  signPriv: string;
  dhPriv: string;
}

const SIGN = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const DH = { name: 'ECDH', namedCurve: 'P-256' } as const;

export async function idOf(signPub: string): Promise<string> {
  return hex(new Uint8Array(await subtle.digest('SHA-256', unb64(signPub))).slice(0, 16));
}

export async function createIdentity(): Promise<{ identity: Identity; stored: StoredIdentity }> {
  const s = await subtle.generateKey(SIGN, true, ['sign', 'verify']);
  const d = await subtle.generateKey(DH, true, ['deriveBits']);
  const stored: StoredIdentity = {
    signPub: b64(await subtle.exportKey('spki', s.publicKey)),
    dhPub: b64(await subtle.exportKey('spki', d.publicKey)),
    signPriv: b64(await subtle.exportKey('pkcs8', s.privateKey)),
    dhPriv: b64(await subtle.exportKey('pkcs8', d.privateKey)),
  };
  return { identity: await loadIdentity(stored), stored };
}

export async function loadIdentity(stored: StoredIdentity): Promise<Identity> {
  return {
    id: await idOf(stored.signPub),
    signPub: stored.signPub,
    dhPub: stored.dhPub,
    signKey: await subtle.importKey('pkcs8', unb64(stored.signPriv), SIGN, false, ['sign']),
    dhKey: await subtle.importKey('pkcs8', unb64(stored.dhPriv), DH, false, ['deriveBits']),
  };
}

export async function sign(identity: Identity, message: string): Promise<string> {
  return b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.signKey, enc.encode(message)));
}

export async function verify(signPub: string, message: string, signature: string): Promise<boolean> {
  try {
    const key = await subtle.importKey('spki', unb64(signPub), SIGN, false, ['verify']);
    return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(signature), enc.encode(message));
  } catch {
    return false;
  }
}

/** What a client signs to prove it holds its key when connecting to the relay. */
export function helloMessage(role: 'hub' | 'device', id: string, challenge: string): string {
  return `${PROTOCOL}|hello|${role}|${id}|${challenge}`;
}

// ---------------------------------------------------------------------------
// session keys

async function hkdf(secret: ArrayBuffer | Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: string, bits: number): Promise<ArrayBuffer> {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, base, bits);
}

export interface Session {
  key: CryptoKey;
  /** Raw key, base64url: stored so the session survives restarts (0600 file on the hub, keystore on phones). */
  raw: string;
  /** 6-digit code both sides display during pairing. */
  confirmCode: string;
}

/**
 * Session between a hub and a device. Both sides call this with their own DH key and the peer's DH public key;
 * `pairSecret` (K from the QR code) binds the session to the pairing so a relay cannot substitute keys.
 */
export async function deriveSession(own: Identity, peerDhPub: string, hubId: string, deviceId: string, pairSecret: Uint8Array<ArrayBuffer>): Promise<Session> {
  const peer = await subtle.importKey('spki', unb64(peerDhPub), DH, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, own.dhKey, 256);
  const keyBits = await hkdf(shared, pairSecret, `${PROTOCOL}|session|${hubId}|${deviceId}`, 256);
  const confirm = new Uint8Array(await hkdf(shared, pairSecret, `${PROTOCOL}|confirm|${hubId}|${deviceId}`, 32));
  const n = (((confirm[0] ?? 0) << 24) | ((confirm[1] ?? 0) << 16) | ((confirm[2] ?? 0) << 8) | (confirm[3] ?? 0)) >>> 0;
  return {
    key: await subtle.importKey('raw', keyBits, 'AES-GCM', false, ['encrypt', 'decrypt']),
    raw: b64(keyBits),
    confirmCode: String(n % 1_000_000).padStart(6, '0'),
  };
}

export async function importSessionKey(raw: string): Promise<CryptoKey> {
  return subtle.importKey('raw', unb64(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------------------
// sealing

export interface Sealed {
  iv: string;
  ct: string;
}

export async function seal(key: CryptoKey, plaintext: string, aad: string): Promise<Sealed> {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return { iv: b64(iv), ct: b64(ct) };
}

export async function open(key: CryptoKey, sealed: Sealed, aad: string): Promise<string> {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv), additionalData: enc.encode(aad) }, key, unb64(sealed.ct));
  return dec.decode(pt);
}

export async function keyFromSecret(secret: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function envelopeAad(to: string, from: string, seq: number): string {
  return `${PROTOCOL}|env|${to}|${from}|${seq}`;
}
