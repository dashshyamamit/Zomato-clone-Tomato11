import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { calculateEta } from '../src/common/utils/geo';
import { canCancelInStatus } from '../src/orders/orders.service';
import { PaymentsService } from '../src/payments/payments.service';
import { RidersService } from '../src/riders/riders.service';
import { classifyDelayReason } from '../src/support/support.service';

describe('Tomato Live Core Rules', () => {
  describe('Cancellation matrix', () => {
    it('enforces role-based cancellation boundaries', () => {
      expect(canCancelInStatus(UserRole.CUSTOMER, OrderStatus.PLACED)).toBe(true);
      expect(canCancelInStatus(UserRole.CUSTOMER, OrderStatus.PAID)).toBe(false);

      expect(canCancelInStatus(UserRole.RESTAURANT, OrderStatus.PAID)).toBe(true);
      expect(canCancelInStatus(UserRole.RESTAURANT, OrderStatus.ACCEPTED)).toBe(true);
      expect(canCancelInStatus(UserRole.RESTAURANT, OrderStatus.READY)).toBe(false);

      expect(canCancelInStatus(UserRole.ADMIN, OrderStatus.READY)).toBe(true);
      expect(canCancelInStatus(UserRole.ADMIN, OrderStatus.PICKED_UP)).toBe(false);
      expect(canCancelInStatus(UserRole.RIDER, OrderStatus.READY)).toBe(false);
    });
  });

  describe('ETA calculation', () => {
    it('uses max(prepLeft, riderToRestaurant) + restaurantToCustomer before pickup', () => {
      const now = new Date('2026-01-01T12:05:00Z');
      const acceptedAt = new Date('2026-01-01T12:00:00Z');
      const eta = calculateEta({
        status: OrderStatus.ACCEPTED,
        prepMinutes: 15,
        acceptedAt,
        restaurant: { lat: 12.9716, lng: 77.5946 },
        customer: { lat: 12.9816, lng: 77.6046 },
        rider: { lat: 12.972, lng: 77.595 },
        now,
      });

      expect(eta.prepLeftMinutes).toBe(10);
      expect(eta.restaurantToCustomerMinutes).toBeGreaterThan(0);
      expect(eta.etaMinutes).toBeGreaterThanOrEqual(10);
    });

    it('uses riderToCustomer after pickup', () => {
      const eta = calculateEta({
        status: OrderStatus.PICKED_UP,
        prepMinutes: 15,
        acceptedAt: new Date(),
        restaurant: { lat: 12.9716, lng: 77.5946 },
        customer: { lat: 12.9816, lng: 77.6046 },
        rider: { lat: 12.979, lng: 77.602 },
      });

      expect(eta.prepLeftMinutes).toBe(0);
      expect(eta.riderToCustomerMinutes).toBeGreaterThan(0);
      expect(eta.etaMinutes).toBe(Math.max(1, eta.riderToCustomerMinutes!));
    });
  });

  describe('Payment webhook HMAC & timestamp security', () => {
    const secret = 'test-webhook-secret';
    const config = {
      get: (_key: string, fallback?: string) => (secret ?? fallback),
    } as unknown as ConfigService;

    const service = new PaymentsService({} as never, {} as never, config);

    it('accepts a valid HMAC-SHA256 signature and fresh timestamp', () => {
      const rawBody = Buffer.from(JSON.stringify({ eventId: 'evt_1', orderId: 'ord_1', amountCents: 500 }));
      const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      const ts = Math.floor(Date.now() / 1000).toString();

      expect(() => service.verifySignatureAndTimestamp(rawBody, sig, ts)).not.toThrow();
    });

    it('rejects tampered signature or stale timestamp (>5 min)', () => {
      const rawBody = Buffer.from('{"eventId":"evt_1"}');
      const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      const staleTs = Math.floor((Date.now() - 6 * 60 * 1000) / 1000).toString();

      expect(() => service.verifySignatureAndTimestamp(rawBody, sig, staleTs)).toThrow(
        UnauthorizedException,
      );
      expect(() =>
        service.verifySignatureAndTimestamp(rawBody, '0'.repeat(64), Math.floor(Date.now() / 1000).toString()),
      ).toThrow(UnauthorizedException);
    });
  });

  describe('Deterministic AI delay reason classifier', () => {
    it('classifies PAYMENT_PENDING, NO_RIDER, RESTAURANT_SLOW, RIDER_OFFLINE, ON_TIME', () => {
      const now = Date.now();
      expect(
        classifyDelayReason({
          status: OrderStatus.PLACED,
          acceptedAt: null,
          readyAt: null,
          prepMinutes: 15,
          riderId: null,
          riderLastSeenMs: null,
          nowMs: now,
        }),
      ).toBe('PAYMENT_PENDING');

      expect(
        classifyDelayReason({
          status: OrderStatus.READY,
          acceptedAt: new Date(now - 10 * 60_000),
          readyAt: new Date(now - 60_000),
          prepMinutes: 15,
          riderId: null,
          riderLastSeenMs: null,
          nowMs: now,
        }),
      ).toBe('NO_RIDER');

      expect(
        classifyDelayReason({
          status: OrderStatus.ACCEPTED,
          acceptedAt: new Date(now - 25 * 60_000),
          readyAt: null,
          prepMinutes: 15,
          riderId: null,
          riderLastSeenMs: null,
          nowMs: now,
        }),
      ).toBe('RESTAURANT_SLOW');

      expect(
        classifyDelayReason({
          status: OrderStatus.PICKED_UP,
          acceptedAt: new Date(now - 20 * 60_000),
          readyAt: new Date(now - 5 * 60_000),
          prepMinutes: 15,
          riderId: 'rider-1',
          riderLastSeenMs: now - 90_000,
          nowMs: now,
        }),
      ).toBe('RIDER_OFFLINE');

      expect(
        classifyDelayReason({
          status: OrderStatus.DELIVERED,
          acceptedAt: new Date(now - 40 * 60_000),
          readyAt: new Date(now - 25 * 60_000),
          prepMinutes: 15,
          riderId: 'rider-1',
          riderLastSeenMs: now - 120_000,
          nowMs: now,
        }),
      ).toBe('ON_TIME');
    });
  });

  describe('50 parallel offer accepts race test', () => {
    it('allows exactly 1 accept to succeed and returns 409 Conflict for the other 49', async () => {
      let orderAssigned = false;

      const fakePrisma = {
        rider: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rider-1', userId: 'user-1' }),
        },
        offer: {
          findUnique: vi.fn().mockResolvedValue({ id: 'offer-1', orderId: 'order-1', riderId: 'rider-1' }),
        },
        $transaction: vi.fn(async (cb: (tx: unknown) => Promise<void>) => {
          // Simulate PostgreSQL row lock + conditional update atomicity
          const tx = {
            $queryRaw: vi.fn().mockResolvedValue([{ id: 'order-1' }]),
            $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
              const sql = strings.join(' ');
              if (sql.includes('UPDATE orders')) {
                if (orderAssigned) return 0;
                orderAssigned = true;
                return 1;
              }
              return 1;
            }),
            orderEvent: { create: vi.fn().mockResolvedValue({}) },
          };
          return cb(tx);
        }),
      };

      const fakeRedis = { publishOrderEvent: vi.fn().mockResolvedValue(undefined) };
      const fakeQueue = { add: vi.fn().mockResolvedValue(undefined) };

      const service = new RidersService(
        fakePrisma as never,
        fakeRedis as never,
        fakeQueue as never,
      );

      const user = {
        sub: 'user-1',
        email: 'rider@tomato.local',
        name: 'Rider 1',
        role: UserRole.RIDER,
      };

      const results = await Promise.allSettled(
        Array.from({ length: 50 }, () => service.acceptOffer('offer-1', user)),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(49);
      for (const r of rejected) {
        if (r.status === 'rejected') {
          expect(r.reason).toBeInstanceOf(ConflictException);
        }
      }
    });
  });
});
