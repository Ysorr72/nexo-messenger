import { supabase } from './supabase';

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;

function base64UrlToUint8Array(value: string) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(char => char.charCodeAt(0)));
}

export function pushSupported() {
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
}

export async function getPushEnabled() {
  if (!pushSupported()) return false;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return Boolean(await registration?.pushManager.getSubscription());
}

export async function enablePush(userId: string) {
  if (!pushSupported()) throw new Error('Этот браузер не поддерживает push-уведомления. На iPhone добавьте NEXO на экран «Домой» и откройте приложение оттуда.');
  if (!VAPID_PUBLIC_KEY) throw new Error('Не настроен публичный ключ push-уведомлений.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Разрешение на уведомления не выдано.');

  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(VAPID_PUBLIC_KEY),
    });
  }
  const json = subscription.toJSON();
  const { error } = await supabase.from('nexo_push_subscriptions').upsert({
    user_id: userId,
    endpoint: subscription.endpoint,
    subscription: json,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'endpoint' });
  if (error) throw new Error(`Не удалось сохранить устройство: ${error.message}`);
  return true;
}

export async function disablePush(userId: string) {
  if (!pushSupported()) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  const { error } = await supabase.from('nexo_push_subscriptions').delete()
    .eq('user_id', userId).eq('endpoint', subscription.endpoint);
  if (error) throw new Error(`Не удалось отключить уведомления: ${error.message}`);
  await subscription.unsubscribe();
}
