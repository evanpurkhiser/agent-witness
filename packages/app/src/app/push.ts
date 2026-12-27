import type {PushSubscriptionRegistration} from 'app/remote/session';
import type {Bytes} from 'app/utils/bytes';
import {b64urlencode} from 'app/utils/bytes';

/**
 * Request a browser push subscription and serialize its encryption material.
 *
 * Call this directly from a user gesture so the browser may show its
 * notification permission prompt.
 */
export async function createPushSubscription(
  registration: ServiceWorkerRegistration,
  applicationServerKey: Bytes,
): Promise<PushSubscriptionRegistration> {
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });

  return serializePushSubscription(subscription);
}

export function serializePushSubscription(
  subscription: PushSubscription,
): PushSubscriptionRegistration {
  const p256Dh = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  if (!p256Dh || !auth) {
    throw new Error('push subscription is missing encryption keys');
  }

  return {
    endpoint: subscription.endpoint,
    expirationTime:
      subscription.expirationTime === null
        ? null
        : Math.trunc(subscription.expirationTime),
    p256Dh: b64urlencode(new Uint8Array(p256Dh)),
    auth: b64urlencode(new Uint8Array(auth)),
  };
}

export async function disablePushSubscription(
  manager: Pick<PushManager, 'getSubscription'>,
): Promise<void> {
  const subscription = await manager.getSubscription();
  if (!subscription) {
    return;
  }

  if (!(await subscription.unsubscribe()) && (await manager.getSubscription())) {
    throw new Error('Could not disable notifications');
  }
}
