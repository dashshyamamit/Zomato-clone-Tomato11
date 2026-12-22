/**
 * Tomato Live 200-Order / 100-Rider Load & Dispatch Simulator
 * Usage: npx tsx scripts/simulator.ts
 */
import * as crypto from 'crypto';

const API_BASE = process.env.API_BASE ?? 'http://localhost:3001';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'tomato-live-webhook-hmac-secret';

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status} ${path}: ${text}`);
  }
  return res.json() as Promise<T>;
}

async function run() {
  console.log(`Starting Tomato Live simulator against ${API_BASE}...`);

  const actors = await api<{
    customers: Array<{ id: string; accessToken: string }>;
    restaurants: Array<{ id: string; restaurantId: string; lat: number; lng: number; accessToken: string }>;
    riders: Array<{ id: string; riderId: string; accessToken: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({ customers: 25, restaurants: 10, riders: 100, admins: 1 }),
  });

  console.log(
    `Provisioned ${actors.customers.length} customers, ${actors.restaurants.length} restaurants, ${actors.riders.length} riders`,
  );

  // 1. Ping all 100 riders near Bangalore coordinates
  await Promise.all(
    actors.riders.map((r, idx) =>
      api('/api/riders/location', {
        method: 'POST',
        headers: { Authorization: `Bearer ${r.accessToken}` },
        body: JSON.stringify({
          lat: 12.9716 + ((idx % 10) - 5) * 0.003,
          lng: 77.5946 + (Math.floor(idx / 10) - 5) * 0.003,
        }),
      }),
    ),
  );
  console.log('100 riders pinged initial locations to Redis GEO.');

  // 2. Create 200 orders, pay them via HMAC webhook, accept & mark READY
  const totalOrders = 200;
  const orderIds: string[] = [];

  for (let i = 0; i < totalOrders; i++) {
    const customer = actors.customers[i % actors.customers.length];
    const restaurant = actors.restaurants[i % actors.restaurants.length];

    const order = await api<{ id: string; totalCents: number }>('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customer.accessToken}`,
        'Idempotency-Key': `sim-${Date.now()}-${i}`,
      },
      body: JSON.stringify({
        restaurantId: restaurant.restaurantId,
        items: [{ name: 'Margherita Pizza', quantity: 1, unitPriceCents: 1299 }],
        deliveryLat: restaurant.lat + 0.01,
        deliveryLng: restaurant.lng + 0.01,
      }),
    });

    const payloadStr = JSON.stringify({
      eventId: `sim-evt-${order.id}`,
      orderId: order.id,
      amountCents: order.totalCents,
      status: 'SUCCEEDED',
    });
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(payloadStr).digest('hex');

    await api('/api/payments/webhook', {
      method: 'POST',
      headers: {
        'x-signature': sig,
        'x-timestamp': Math.floor(Date.now() / 1000).toString(),
      },
      body: payloadStr,
    });

    await api(`/api/orders/${order.id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.accessToken}` },
      body: '{}',
    });

    await api(`/api/orders/${order.id}/ready`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.accessToken}` },
      body: '{}',
    });

    orderIds.push(order.id);
  }

  console.log(`Created, paid, and marked READY all ${orderIds.length} orders.`);

  // 3. Poll rider offers, accept, pickup, and deliver until all 200 are delivered
  const delivered = new Set<string>();
  let rounds = 0;

  while (delivered.size < totalOrders && rounds < 40) {
    rounds++;
    await new Promise((r) => setTimeout(r, 1000));

    await Promise.all(
      actors.riders.map(async (r) => {
        const offers = await api<Array<{ id: string; orderId: string }>>('/api/riders/offers', {
          headers: { Authorization: `Bearer ${r.accessToken}` },
        });
        for (const offer of offers) {
          try {
            await api(`/api/riders/offers/${offer.id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${r.accessToken}` },
              body: '{}',
            });
            await api(`/api/orders/${offer.orderId}/pickup`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${r.accessToken}` },
              body: '{}',
            });
            await api(`/api/orders/${offer.orderId}/deliver`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${r.accessToken}` },
              body: '{}',
            });
            delivered.add(offer.orderId);
          } catch {
            // 409 Conflict expected when capacity reached or race lost
          }
        }
      }),
    );

    console.log(`Round ${rounds}: ${delivered.size}/${totalOrders} delivered`);
  }

  console.log(`Simulator finished: ${delivered.size}/${totalOrders} orders delivered.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
