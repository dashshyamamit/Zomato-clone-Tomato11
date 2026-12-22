import { Injectable, MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { calculateEta, EtaBreakdown } from '../common/utils/geo';
import { OrdersService } from '../orders/orders.service';
import { RedisService, RIDERS_GEO_KEY } from '../redis/redis.service';

@Injectable()
export class TrackingService {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly redis: RedisService,
  ) {}

  async getEta(orderId: string, user: AuthUser): Promise<EtaBreakdown> {
    const order = await this.ordersService.getOrderForUser(orderId, user);
    let riderCoords: { lat: number; lng: number } | null = null;

    if (order.riderId) {
      const pos = await this.redis.client.geopos(RIDERS_GEO_KEY, order.riderId);
      const entry = pos?.[0];
      if (entry && entry[0] && entry[1]) {
        riderCoords = { lng: Number(entry[0]), lat: Number(entry[1]) };
      } else if (order.rider?.lastLat != null && order.rider?.lastLng != null) {
        riderCoords = { lat: order.rider.lastLat, lng: order.rider.lastLng };
      }
    }

    return calculateEta({
      status: order.status,
      prepMinutes: order.prepMinutes,
      acceptedAt: order.acceptedAt,
      restaurant: { lat: order.restaurant.lat, lng: order.restaurant.lng },
      customer: { lat: order.deliveryLat, lng: order.deliveryLng },
      rider: riderCoords,
    });
  }

  /**
   * Emits the current order snapshot + ETA first, then streams live Redis Pub/Sub events.
   */
  async streamOrder(orderId: string, user: AuthUser): Promise<Observable<MessageEvent>> {
    const order = await this.ordersService.getOrderForUser(orderId, user);
    const eta = await this.getEta(orderId, user);

    return new Observable<MessageEvent>((subscriber) => {
      // 1. Send initial state immediately on connect
      subscriber.next({
        data: {
          type: 'INITIAL_STATE',
          orderId: order.id,
          status: order.status,
          riderId: order.riderId,
          eta,
          events: order.events,
          timestamp: new Date().toISOString(),
        },
      });

      // 2. Subscribe to live Redis Pub/Sub channel
      const sub = this.redis.createSubscriber();
      const channel = this.redis.orderChannel(orderId);

      sub.subscribe(channel).catch((err) => subscriber.error(err));
      sub.on('message', (_chan, message) => {
        try {
          subscriber.next({ data: JSON.parse(message) });
        } catch {
          subscriber.next({ data: message });
        }
      });

      return () => {
        sub.unsubscribe(channel).catch(() => undefined);
        sub.quit().catch(() => undefined);
      };
    });
  }
}
