import webpush from 'web-push';
import { isKnownPushEndpoint } from '@/lib/pushHosts';

const vapidPublic = process.env.VAPID_PUBLIC_KEY;
const vapidPrivate = process.env.VAPID_PRIVATE_KEY;
const vapidSubject = process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com';

let configured = false;
if (vapidPublic && vapidPrivate) {
  webpush.setVapidDetails(vapidSubject, vapidPublic, vapidPrivate);
  configured = true;
}

export async function sendPushNotification(
  subscription: any,
  payload: { title: string; body: string; url?: string }
) {
  if (!configured) return { success: false, error: 'VAPID keys not configured' };
  // Re-checked at send time: rows saved before the allowlist existed are never POSTed to.
  if (!isKnownPushEndpoint(subscription?.endpoint ?? '')) return { success: false, error: 'unknown push service', gone: true };
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload));
    return { success: true };
  } catch (e: any) {
    // 404/410: the subscription expired. 401/403: it was made with another VAPID key
    // (key rotation) — the browser re-subscribes itself (PushSubscribe syncPushSubscription).
    return { success: false, error: e.message, gone: [401, 403, 404, 410].includes(e?.statusCode) };
  }
}

export function isPushConfigured() {
  return configured;
}
