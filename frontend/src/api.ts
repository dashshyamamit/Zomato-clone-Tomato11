export type Role = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';

export interface Actor {
  id: string;
  email: string;
  name: string;
  role: Role;
  restaurantId?: string | null;
  riderId?: string | null;
  accessToken: string;
}

export interface OrderRecord {
  id: string;
  status: string;
  totalCents: number;
  restaurantId: string;
  riderId: string | null;
  deliveryLat: number;
  deliveryLng: number;
  createdAt: string;
  restaurant?: { name: string; lat: number; lng: number };
}

export interface EtaBreakdown {
  etaMinutes: number;
  prepLeftMinutes: number;
  riderToRestaurantMinutes: number | null;
  restaurantToCustomerMinutes: number;
  riderToCustomerMinutes: number | null;
}

export interface SupportReply {
  status: string;
  delayReason: string;
  etaMinutes: number;
  reply: string;
  source: 'llm' | 'template';
}

const API_BASE = import.meta.env.VITE_API_BASE ?? '';

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string,
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error(
      Array.isArray(body.message) ? body.message.join(', ') : body.message ?? res.statusText,
    );
  }
  return res.json() as Promise<T>;
}

export function createOrderStream(orderId: string, token: string): EventSource {
  const url = `${API_BASE}/api/orders/${orderId}/stream?token=${encodeURIComponent(token)}`;
  return new EventSource(url);
}
