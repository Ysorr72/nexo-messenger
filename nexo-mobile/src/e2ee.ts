import { supabase } from './supabase';

const DB_NAME = 'nexo-e2ee-local';
const DB_VERSION = 1;
const STORE = 'devices';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type LocalDevice = {
  id: string;
  userId: string;
  identitySigningPrivate: CryptoKey;
  signedPrekeyPrivate: CryptoKey;
  signedPrekeyPublic: JsonWebKey;
  identitySigningPublic: JsonWebKey;
};

export type PublicDevice = {
  id: string;
  user_id: string;
  identity_key_public: string;
  signed_prekey_public: string;
  signed_prekey_signature: string;
  revoked_at?: string | null;
};

type Envelope = {
  recipientDeviceId: string;
  ephemeralPublicKey: JsonWebKey;
  salt: string;
  iv: string;
  ciphertext: string;
  signature: string;
};

export type EncryptedPayload = { v: 1; envelopes: Envelope[] };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'userId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Не удалось открыть локальное хранилище ключей'));
  });
}

async function readLocalDevice(userId: string): Promise<LocalDevice | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(userId);
    request.onsuccess = () => { db.close(); resolve((request.result as LocalDevice | undefined) || null); };
    request.onerror = () => { db.close(); reject(request.error); };
  });
}

async function saveLocalDevice(device: LocalDevice): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(device);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Не удалось сохранить ключи на устройстве')); };
  });
}

const toBase64 = (input: ArrayBuffer | Uint8Array): string => {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const fromBase64 = (value: string): Uint8Array => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const parseJson = <T,>(value: string): T => JSON.parse(value) as T;

export async function ensureLocalDevice(userId: string): Promise<LocalDevice> {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) throw new Error('Для шифрования нужен современный браузер и защищённое соединение HTTPS.');
  const saved = await readLocalDevice(userId);
  if (saved) {
    const { data, error } = await supabase.from('nexo_devices').select('id').eq('id', saved.id).eq('user_id', userId).is('revoked_at', null).maybeSingle();
    if (!error && data) return saved;
  }

  const signingPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const prekeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const identitySigningPublic = await crypto.subtle.exportKey('jwk', signingPair.publicKey);
  const signedPrekeyPublic = await crypto.subtle.exportKey('jwk', prekeyPair.publicKey);
  const prekeyBytes = encoder.encode(JSON.stringify(signedPrekeyPublic));
  const signedPrekeySignature = toBase64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPair.privateKey, prekeyBytes));
  const id = crypto.randomUUID();
  const registrationId = Math.floor(Math.random() * 2_000_000_000) + 1;
  const { error } = await supabase.from('nexo_devices').insert({
    id,
    user_id: userId,
    device_name: 'NEXO Web',
    identity_key_public: JSON.stringify({ signing: identitySigningPublic }),
    signed_prekey_public: JSON.stringify(signedPrekeyPublic),
    signed_prekey_signature: signedPrekeySignature,
    registration_id: registrationId,
  });
  if (error) throw new Error(`Не удалось зарегистрировать ключ устройства: ${error.message}`);

  const local: LocalDevice = {
    id,
    userId,
    identitySigningPrivate: signingPair.privateKey,
    signedPrekeyPrivate: prekeyPair.privateKey,
    signedPrekeyPublic,
    identitySigningPublic,
  };
  await saveLocalDevice(local);
  return local;
}

function identitySigningJwk(device: PublicDevice): JsonWebKey {
  const parsed = parseJson<{ signing: JsonWebKey }>(device.identity_key_public);
  if (!parsed.signing?.x || !parsed.signing?.y) throw new Error('Некорректный открытый ключ устройства.');
  return parsed.signing;
}

async function verifyDevicePrekey(device: PublicDevice): Promise<JsonWebKey> {
  const signingJwk = identitySigningJwk(device);
  const prekeyJwk = parseJson<JsonWebKey>(device.signed_prekey_public);
  const signingKey = await crypto.subtle.importKey('jwk', signingJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    fromBase64(device.signed_prekey_signature),
    encoder.encode(JSON.stringify(prekeyJwk)),
  );
  if (!valid) throw new Error('Подпись ключа собеседника не прошла проверку. Отправка остановлена.');
  return prekeyJwk;
}

function envelopeSignatureInput(conversationId: string, messageId: string, senderDeviceId: string, envelope: Omit<Envelope, 'signature'>): string {
  return [
    'NEXO-E2EE-1', conversationId, messageId, senderDeviceId, envelope.recipientDeviceId,
    JSON.stringify(envelope.ephemeralPublicKey), envelope.salt, envelope.iv, envelope.ciphertext,
  ].join('|');
}

async function deriveAesKey(sharedSecret: ArrayBuffer, salt: Uint8Array, info: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(info) },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptForDevice(
  plaintext: string,
  conversationId: string,
  messageId: string,
  sender: LocalDevice,
  recipient: PublicDevice,
): Promise<Envelope> {
  const recipientPrekey = await verifyDevicePrekey(recipient);
  const recipientPublic = await crypto.subtle.importKey('jwk', recipientPrekey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const ephemeralPublicKey = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: recipientPublic }, ephemeral.privateKey, 256);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const info = `NEXO-E2EE-1|${conversationId}|${messageId}|${recipient.id}`;
  const aesKey = await deriveAesKey(shared, salt, info);
  const additionalData = encoder.encode(`NEXO-E2EE-1|${conversationId}|${messageId}|${sender.id}|${recipient.id}`);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData, tagLength: 128 }, aesKey, encoder.encode(plaintext));
  const unsigned: Omit<Envelope, 'signature'> = {
    recipientDeviceId: recipient.id,
    ephemeralPublicKey,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(encrypted),
  };
  const signature = toBase64(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    sender.identitySigningPrivate,
    encoder.encode(envelopeSignatureInput(conversationId, messageId, sender.id, unsigned)),
  ));
  return { ...unsigned, signature };
}

export async function encryptMessage(
  plaintext: string,
  conversationId: string,
  messageId: string,
  sender: LocalDevice,
  participants: string[],
): Promise<EncryptedPayload> {
  const userIds = [...new Set(participants)];
  const { data, error } = await supabase
    .from('nexo_devices')
    .select('id,user_id,identity_key_public,signed_prekey_public,signed_prekey_signature,revoked_at')
    .in('user_id', userIds)
    .is('revoked_at', null);
  if (error) throw new Error(`Не удалось получить открытые ключи участников: ${error.message}`);
  const devices = (data || []) as PublicDevice[];
  const missing = userIds.filter(userId => !devices.some(device => device.user_id === userId));
  if (missing.length) throw new Error('Не все участники зарегистрировали ключи NEXO. Попросите каждого открыть обновлённое приложение и войти в аккаунт.');
  if (!devices.some(device => device.id === sender.id)) throw new Error('Ключ этого устройства не найден. Перезагрузите приложение и войдите снова.');
  const envelopes = await Promise.all(devices.map(device => encryptForDevice(plaintext, conversationId, messageId, sender, device)));
  return { v: 1, envelopes };
}

export async function decryptMessage(
  payloadValue: string,
  conversationId: string,
  messageId: string,
  senderDeviceId: string,
  local: LocalDevice,
  senderDevice: PublicDevice | undefined,
): Promise<string> {
  if (!senderDevice) throw new Error('Не найден открытый ключ отправителя.');
  const payload = parseJson<EncryptedPayload>(payloadValue);
  if (payload.v !== 1 || !Array.isArray(payload.envelopes)) throw new Error('Неизвестный формат зашифрованного сообщения.');
  const envelope = payload.envelopes.find(item => item.recipientDeviceId === local.id);
  if (!envelope) throw new Error('Сообщение отправлено на другое устройство.');

  const signingJwk = identitySigningJwk(senderDevice);
  const signingKey = await crypto.subtle.importKey('jwk', signingJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const { signature, ...unsigned } = envelope;
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    fromBase64(signature),
    encoder.encode(envelopeSignatureInput(conversationId, messageId, senderDeviceId, unsigned)),
  );
  if (!valid) throw new Error('Подпись сообщения не прошла проверку.');

  const ephemeralPublic = await crypto.subtle.importKey('jwk', envelope.ephemeralPublicKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeralPublic }, local.signedPrekeyPrivate, 256);
  const salt = fromBase64(envelope.salt);
  const iv = fromBase64(envelope.iv);
  const info = `NEXO-E2EE-1|${conversationId}|${messageId}|${local.id}`;
  const aesKey = await deriveAesKey(shared, salt, info);
  const additionalData = encoder.encode(`NEXO-E2EE-1|${conversationId}|${messageId}|${senderDeviceId}|${local.id}`);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData, tagLength: 128 },
    aesKey,
    fromBase64(envelope.ciphertext),
  );
  return decoder.decode(plaintext);
}
