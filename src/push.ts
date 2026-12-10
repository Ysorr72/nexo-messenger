import { supabase } from './supabase';

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;
function base64UrlToUint8Array(value:string) {
  if(!/^[A-Za-z0-9_-]+$/.test(value))throw new Error('VAPID public key имеет неверный формат.');
  const padding='='.repeat((4-(value.length%4))%4);
  const raw=atob((value+padding).replace(/-/g,'+').replace(/_/g,'/'));
  const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
  if(bytes.length!==65)throw new Error('VAPID public key должен быть 65 байт. Проверьте VITE_VAPID_PUBLIC_KEY в Cloudflare Pages.');
  return bytes;
}

export function pushSupported() {
  return typeof window!=='undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export async function getPushEnabled(userId:string) {
  if(!pushSupported()||!userId)return false;
  const registration=await navigator.serviceWorker.getRegistration('/');
  const subscription=await registration?.pushManager.getSubscription();
  if(!subscription||Notification.permission!=='granted')return false;
  const {data,error}=await supabase.from('nexo_push_subscriptions').select('endpoint')
    .eq('user_id',userId).eq('endpoint',subscription.endpoint).maybeSingle();
  return !error&&Boolean(data);
}

export async function enablePush(userId:string) {
  if(!pushSupported())throw new Error('Push требует HTTPS и браузер с поддержкой уведомлений. На iPhone добавьте NEXO на экран «Домой».');
  if(!VAPID_PUBLIC_KEY)throw new Error('Не задан VITE_VAPID_PUBLIC_KEY в переменных сборки Cloudflare Pages.');
  const applicationServerKey=base64UrlToUint8Array(VAPID_PUBLIC_KEY);
  if(Notification.permission==='denied')throw new Error('Уведомления запрещены в настройках браузера для этого сайта.');
  const permission=Notification.permission==='granted'?'granted':await Notification.requestPermission();
  if(permission!=='granted')throw new Error('Разрешение на уведомления не выдано.');
  const registered=await navigator.serviceWorker.register('/sw.js',{scope:'/'});
  await navigator.serviceWorker.ready;
  const registration=await navigator.serviceWorker.getRegistration('/');
  if(!registration?.active)throw new Error('Service Worker не запустился. Обновите страницу и попробуйте снова.');
  let subscription=await registered.pushManager.getSubscription();
  if(!subscription)subscription=await registered.pushManager.subscribe({userVisibleOnly:true,applicationServerKey});
  const {error}=await supabase.from('nexo_push_subscriptions').upsert({
    user_id:userId,endpoint:subscription.endpoint,subscription:subscription.toJSON(),updated_at:new Date().toISOString()
  },{onConflict:'endpoint'});
  if(error)throw new Error(`Не удалось сохранить push-подписку. Проверьте миграцию nexo_push_subscriptions в Supabase: ${error.message}`);
  return true;
}

export async function disablePush(userId:string) {
  if(!pushSupported())return;
  const registration=await navigator.serviceWorker.getRegistration('/');
  const subscription=await registration?.pushManager.getSubscription();
  if(!subscription)return;
  const {error}=await supabase.from('nexo_push_subscriptions').delete().eq('user_id',userId).eq('endpoint',subscription.endpoint);
  if(error)throw new Error(error.message);
  await subscription.unsubscribe();
}
