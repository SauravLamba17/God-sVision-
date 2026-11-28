'use client';
import { useState, useEffect } from 'react';

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map(char => char.charCodeAt(0)));
}

const serverKey = () => {
  const k = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  return k ? urlBase64ToUint8Array(k) : null;
};

const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) =>
  !!a && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);

async function saveSubscription(sub: PushSubscription) {
  const res = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub),
  });
  if (!res.ok) throw new Error(`server answered ${res.status}`);
}

/**
 * Keeps this browser's push subscription on the server's CURRENT VAPID key.
 * After a key rotation, pushes to a subscription made with the old key fail
 * (the server then drops that row), so a browser that already granted push
 * silently re-subscribes with the new key and saves it. Runs app-wide from
 * AlertChecker; does nothing where push was never enabled.
 */
export async function syncPushSubscription(): Promise<'none' | 'current' | 'renewed'> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || Notification.permission !== 'granted') return 'none';
  const key = serverKey();
  const reg = key && (await navigator.serviceWorker.getRegistration());
  const sub = reg && (await reg.pushManager.getSubscription());
  if (!key || !reg || !sub) return 'none';
  if (sameKey(sub.options.applicationServerKey, key)) return 'current';
  await sub.unsubscribe();
  await saveSubscription(await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  return 'renewed';
}

export function PushSubscribe() {
  const [subscribed, setSubscribed] = useState(false);
  const [supported, setSupported] = useState(false);

  useEffect(() => {
    const ok = 'serviceWorker' in navigator && 'PushManager' in window;
    setSupported(ok);
    if (ok) syncPushSubscription().then(s => setSubscribed(s !== 'none')).catch(() => {});
  }, []);

  const subscribe = async () => {
    try {
      await navigator.serviceWorker.register('/sw.js');
      const reg = await navigator.serviceWorker.ready;
      const key = serverKey();
      if (!key) {
        alert('Push notifications not configured');
        return;
      }
      await saveSubscription(await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      setSubscribed(true);
    } catch (e) {
      console.error('[Push] Subscribe failed:', e);
    }
  };

  if (!supported) return null;

  return (
    <button onClick={subscribe} disabled={subscribed} style={{
      background: subscribed ? 'var(--bg-hover)' : 'transparent',
      border: '1px solid var(--border-color)',
      color: subscribed ? 'var(--text-positive)' : 'var(--text-secondary)',
      padding: '6px 14px', fontSize: '10px', fontWeight: 700,
      borderRadius: '3px', cursor: subscribed ? 'default' : 'pointer',
      fontFamily: 'inherit',
    }}>
      {subscribed ? '✓ PUSH ENABLED' : '🔔 ENABLE PUSH ALERTS'}
    </button>
  );
}
