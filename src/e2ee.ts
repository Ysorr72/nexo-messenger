import { supabase } from './supabase';

const DB_NAME = 'nexo-e2ee-local';
const DB_VERSION = 1;
const STORE = 'devices';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type LocalDevice = {
  id: string; userId: string; identitySigningPrivate: CryptoKey;
  signedPrekeyPrivate: CryptoKey; signedPrekeyPublic: JsonWebKey;
  identitySigningPublic: JsonWebKey;
};
export type PublicDevice = {
  id: string; user_id: string; identity_key_public: string;
  signed_prekey_public: string; signed_prekey_signature: string;
  revoked_at?: string | null;
};
type Envelope = {
  recipientDeviceId: string; ephemeralPublicKey: JsonWebKey;
  salt: string; iv: string; ciphertext: string; signature: string;
};
export type EncryptedPayload = { v: 1; envelopes: Envelope[] };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE))
        request.result.createObjectStore(STORE, { keyPath: 'userId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Не удалось открыть хранилище ключей'));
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
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Не удалось сохранить ключи')); };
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

export async function encryptVoiceBlob(blob:Blob,aadText:string):Promise<{ciphertext:Blob;key:string;iv:string}> {
  const keyBytes=randomBytes(32),ivBytes=randomBytes(12);
  const key=await crypto.subtle.importKey('raw',keyBytes,{name:'AES-GCM'},false,['encrypt']);
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv:ivBytes,additionalData:encoder.encode(aadText),tagLength:128},key,await blob.arrayBuffer());
  return {ciphertext:new Blob([ciphertext],{type:'application/octet-stream'}),key:toBase64(keyBytes),iv:toBase64(ivBytes)};
}
export async function decryptVoiceBlob(blob:Blob,keyValue:string,ivValue:string,mimeType:string,aadText:string):Promise<Blob> {
  const keyBytes=fromBase64(keyValue),ivBytes=fromBase64(ivValue);
  if(keyBytes.length!==32||ivBytes.length!==12)throw new Error('Некорректный ключ голосового сообщения.');
  const key=await crypto.subtle.importKey('raw',keyBytes,{name:'AES-GCM'},false,['decrypt']);
  const plaintext=await crypto.subtle.decrypt({name:'AES-GCM',iv:ivBytes,additionalData:encoder.encode(aadText),tagLength:128},key,await blob.arrayBuffer());
  return new Blob([plaintext],{type:mimeType});
}

export async function ensureLocalDevice(userId: string): Promise<LocalDevice> {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB)
    throw new Error('Для шифрования нужен современный браузер и HTTPS.');
  const saved = await readLocalDevice(userId);
  if (saved) {
    const { data, error } = await supabase.from('nexo_devices').select('id')
      .eq('id', saved.id).eq('user_id', userId).is('revoked_at', null).maybeSingle();
    if (!error && data) return saved;
  }
  const signingPair = await crypto.subtle.generateKey({ name:'ECDSA', namedCurve:'P-256' }, false, ['sign','verify']);
  const prekeyPair = await crypto.subtle.generateKey({ name:'ECDH', namedCurve:'P-256' }, false, ['deriveBits']);
  const identitySigningPublic = await crypto.subtle.exportKey('jwk', signingPair.publicKey);
  const signedPrekeyPublic = await crypto.subtle.exportKey('jwk', prekeyPair.publicKey);
  const signature = toBase64(await crypto.subtle.sign(
    { name:'ECDSA', hash:'SHA-256' }, signingPair.privateKey, encoder.encode(JSON.stringify(signedPrekeyPublic))
  ));
  const id = crypto.randomUUID();
  const { error } = await supabase.from('nexo_devices').insert({
    id, user_id:userId, device_name:'NEXO Web',
    identity_key_public:JSON.stringify({ signing:identitySigningPublic }),
    signed_prekey_public:JSON.stringify(signedPrekeyPublic),
    signed_prekey_signature:signature,
    registration_id:Math.floor(Math.random()*2_000_000_000)+1
  });
  if (error) throw new Error(`Не удалось зарегистрировать ключ устройства: ${error.message}`);
  const local: LocalDevice = {
    id, userId, identitySigningPrivate:signingPair.privateKey,
    signedPrekeyPrivate:prekeyPair.privateKey, signedPrekeyPublic, identitySigningPublic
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
  const signingKey = await crypto.subtle.importKey('jwk', signingJwk, {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
  const valid = await crypto.subtle.verify(
    {name:'ECDSA',hash:'SHA-256'}, signingKey, fromBase64(device.signed_prekey_signature),
    encoder.encode(JSON.stringify(prekeyJwk))
  );
  if (!valid) throw new Error('Подпись ключа собеседника не прошла проверку. Отправка остановлена.');
  return prekeyJwk;
}
function envelopeSignatureInput(cid:string, mid:string, sender:string, e:Omit<Envelope,'signature'>):string {
  return ['NEXO-E2EE-1',cid,mid,sender,e.recipientDeviceId,JSON.stringify(e.ephemeralPublicKey),e.salt,e.iv,e.ciphertext].join('|');
}
async function deriveAesKey(shared:ArrayBuffer,salt:Uint8Array,info:string):Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw',shared,'HKDF',false,['deriveKey']);
  return crypto.subtle.deriveKey(
    {name:'HKDF',hash:'SHA-256',salt,info:encoder.encode(info)},material,
    {name:'AES-GCM',length:256},false,['encrypt','decrypt']
  );
}
async function encryptForDevice(text:string,cid:string,mid:string,sender:LocalDevice,recipient:PublicDevice):Promise<Envelope> {
  const prekey = await verifyDevicePrekey(recipient);
  const recipientPublic = await crypto.subtle.importKey('jwk',prekey,{name:'ECDH',namedCurve:'P-256'},false,[]);
  const ephemeral = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
  const ephemeralPublicKey = await crypto.subtle.exportKey('jwk',ephemeral.publicKey);
  const shared = await crypto.subtle.deriveBits({name:'ECDH',public:recipientPublic},ephemeral.privateKey,256);
  const salt = randomBytes(16), iv = randomBytes(12);
  const aesKey = await deriveAesKey(shared,salt,`NEXO-E2EE-1|${cid}|${mid}|${recipient.id}`);
  const aad = encoder.encode(`NEXO-E2EE-1|${cid}|${mid}|${sender.id}|${recipient.id}`);
  const encrypted = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad,tagLength:128},aesKey,encoder.encode(text));
  const unsigned:Omit<Envelope,'signature'> = {
    recipientDeviceId:recipient.id,ephemeralPublicKey,salt:toBase64(salt),iv:toBase64(iv),ciphertext:toBase64(encrypted)
  };
  const signature = toBase64(await crypto.subtle.sign(
    {name:'ECDSA',hash:'SHA-256'},sender.identitySigningPrivate,
    encoder.encode(envelopeSignatureInput(cid,mid,sender.id,unsigned))
  ));
  return {...unsigned,signature};
}
export async function encryptMessage(text:string,cid:string,mid:string,sender:LocalDevice,participants:string[]):Promise<EncryptedPayload> {
  const ids = [...new Set(participants)];
  const {data,error} = await supabase.from('nexo_devices')
    .select('id,user_id,identity_key_public,signed_prekey_public,signed_prekey_signature,revoked_at')
    .in('user_id',ids).is('revoked_at',null);
  if (error) throw new Error(`Не удалось получить открытые ключи участников: ${error.message}`);
  const devices = (data||[]) as PublicDevice[];
  const missing = ids.filter(id=>!devices.some(d=>d.user_id===id));
  if (missing.length) throw new Error('Не все участники зарегистрировали ключи NEXO. Попросите их открыть приложение и войти.');
  if (!devices.some(d=>d.id===sender.id)) throw new Error('Ключ этого устройства не найден. Перезагрузите приложение.');
  return {v:1,envelopes:await Promise.all(devices.map(d=>encryptForDevice(text,cid,mid,sender,d)))};
}
export async function decryptMessage(payloadValue:string,cid:string,mid:string,senderDeviceId:string,local:LocalDevice,senderDevice:PublicDevice|undefined):Promise<string> {
  if (!senderDevice) throw new Error('Не найден открытый ключ отправителя.');
  const payload = parseJson<EncryptedPayload>(payloadValue);
  if (payload.v!==1 || !Array.isArray(payload.envelopes)) throw new Error('Неизвестный формат сообщения.');
  const envelope = payload.envelopes.find(e=>e.recipientDeviceId===local.id);
  if (!envelope) throw new Error('Сообщение отправлено на другое устройство.');
  const signingKey = await crypto.subtle.importKey('jwk',identitySigningJwk(senderDevice),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  const {signature,...unsigned} = envelope;
  const valid = await crypto.subtle.verify(
    {name:'ECDSA',hash:'SHA-256'},signingKey,fromBase64(signature),
    encoder.encode(envelopeSignatureInput(cid,mid,senderDeviceId,unsigned))
  );
  if (!valid) throw new Error('Подпись сообщения не прошла проверку.');
  const ephemeral = await crypto.subtle.importKey('jwk',envelope.ephemeralPublicKey,{name:'ECDH',namedCurve:'P-256'},false,[]);
  const shared = await crypto.subtle.deriveBits({name:'ECDH',public:ephemeral},local.signedPrekeyPrivate,256);
  const aesKey = await deriveAesKey(shared,fromBase64(envelope.salt),`NEXO-E2EE-1|${cid}|${mid}|${local.id}`);
  const aad = encoder.encode(`NEXO-E2EE-1|${cid}|${mid}|${senderDeviceId}|${local.id}`);
  const plain = await crypto.subtle.decrypt(
    {name:'AES-GCM',iv:fromBase64(envelope.iv),additionalData:aad,tagLength:128},aesKey,fromBase64(envelope.ciphertext)
  );
  return decoder.decode(plain);
}
