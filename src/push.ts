import { supabase } from './supabase';
const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;
function base64UrlToUint8Array(value:string) {
  const padding='='.repeat((4-(value.length%4))%4);
  const raw=atob((value+padding).replace(/-/g,'+').replace(/_/g,'/'));
  return Uint8Array.from([...raw].map(c=>c.charCodeAt(0)));
}
export function pushSupported() {
  return typeof window!=='undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
export async function getPushEnabled() {
  if(!pushSupported()) return false;
  const reg=await navigator.serviceWorker.getRegistration('/');
  return Boolean(await reg?.pushManager.getSubscription());
}
export async function enablePush(userId:string) {
  if(!pushSupported()) throw new Error('На iPhone добавьте NEXO на экран «Домой» и откройте приложение оттуда.');
  if(!VAPID_PUBLIC_KEY) throw new Error('Не настроен публичный VAPID-ключ.');
  const permission=await Notification.requestPermission();
  if(permission!=='granted') throw new Error('Разрешение на уведомления не выдано.');
  const reg=await navigator.serviceWorker.register('/sw.js',{scope:'/'});
  await navigator.serviceWorker.ready;
  let sub=await reg.pushManager.getSubscription();
  if(!sub) sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:base64UrlToUint8Array(VAPID_PUBLIC_KEY)});
  const {error}=await supabase.from('nexo_push_subscriptions').upsert({
    user_id:userId,endpoint:sub.endpoint,subscription:sub.toJSON(),updated_at:new Date().toISOString()
  },{onConflict:'endpoint'});
  if(error) throw new Error(error.message);
  return true;
}
export async function disablePush(userId:string) {
  if(!pushSupported()) return;
  const reg=await navigator.serviceWorker.getRegistration('/');
  const sub=await reg?.pushManager.getSubscription();
  if(!sub) return;
  const {error}=await supabase.from('nexo_push_subscriptions').delete().eq('user_id',userId).eq('endpoint',sub.endpoint);
  if(error) throw new Error(error.message);
  await sub.unsubscribe();
}
