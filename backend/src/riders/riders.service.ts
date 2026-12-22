import { InjectQueue } from '@nestjs/bullmq';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OfferStatus, OrderStatus } from '@prisma/client';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { PrismaService } from '../database/prisma.service';
import { DISPATCH_QUEUE } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';

export const LocationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export type LocationPingDto = z.infer<typeof LocationPingSchema>;

@Injectable()
export class RidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  async pingLocation(user: AuthUser, dto: LocationPingDto) {
    const rider = await this.prisma.rider.findUnique({ where: { userId: user.sub } });
    if (!rider) {
      throw new NotFoundException('Rider profile not found');
    }

    // Write only to Redis GEO + ZSET (never write every ping to PostgreSQL)
    await this.redis.updateRiderLocation(rider.id, dto.lat, dto.lng);

    // Notify any active orders assigned to this rider over SSE Pub/Sub
    const activeOrders = await this.prisma.order.findMany({
      where: {
        riderId: rider.id,
        status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] },
      },
      select: { id: true, status: true },
    });

    await Promise.all(
      activeOrders.map((o) =>
        this.redis.publishOrderEvent(o.id, {
          type: 'RIDER_LOCATION',
          orderId: o.id,
          riderId: rider.id,
          lat: dto.lat,
          lng: dto.lng,
          status: o.status,
        }),
      ),
    );

    return { ok: true, riderId: rider.id, lat: dto.lat, lng: dto.lng };
  }

  async listMyOffers(user: AuthUser) {
    const rider = await this.prisma.rider.findUnique({ where: { userId: user.sub } });
    if (!rider) throw new NotFoundException('Rider profile not found');

    return this.prisma.offer.findMany({
      where: { riderId: rider.id, status: OfferStatus.PENDING },
      include: { order: { include: { restaurant: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Atomically accepts an offer using strict lock order: orders -> offers -> riders.
   * Rolls back and throws 409 Conflict if any conditional UPDATE affects 0 rows.
   */
  async acceptOffer(offerId: string, user: AuthUser) {
    const rider = await this.prisma.rider.findUnique({ where: { userId: user.sub } });
    if (!rider) {
      throw new NotFoundException('Rider profile not found');
    }

    const offerMeta = await this.prisma.offer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offerMeta) {
      throw new NotFoundException('Offer not found');
    }
    if (offerMeta.riderId !== rider.id) {
      throw new ForbiddenException('Offer is not assigned to this rider');
    }

    const orderId = offerMeta.orderId;

    await this.prisma.$transaction(async (tx) => {
      // 1. Lock order row first
      const lockedOrders = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE
      `;
      if (lockedOrders.length === 0) {
        throw new ConflictException('Order not available');
      }

      // 2. Conditionally accept offer (must be PENDING and not expired)
      const offerUpdated = await tx.$executeRaw`
        UPDATE offers
        SET status = 'ACCEPTED'::"OfferStatus", updated_at = clock_timestamp()
        WHERE id = ${offerId}::uuid
          AND rider_id = ${rider.id}::uuid
          AND order_id = ${orderId}::uuid
          AND status = 'PENDING'::"OfferStatus"
          AND expires_at > clock_timestamp()
      `;
      if (offerUpdated === 0) {
        throw new ConflictException('Offer expired, already handled, or invalid');
      }

      // 3. Conditionally assign rider to READY unassigned order
      const orderUpdated = await tx.$executeRaw`
        UPDATE orders
        SET rider_id = ${rider.id}::uuid, updated_at = clock_timestamp()
        WHERE id = ${orderId}::uuid
          AND status = 'READY'::"OrderStatus"
          AND rider_id IS NULL
      `;
      if (orderUpdated === 0) {
        throw new ConflictException('Order already assigned or no longer READY');
      }

      // 4. Conditionally increment rider active_count
      const riderUpdated = await tx.$executeRaw`
        UPDATE riders
        SET active_count = active_count + 1, updated_at = clock_timestamp()
        WHERE id = ${rider.id}::uuid
          AND active_count < capacity
      `;
      if (riderUpdated === 0) {
        throw new ConflictException('Rider has reached maximum delivery capacity');
      }

      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'RIDER_ASSIGNED',
          status: OrderStatus.READY,
          actorId: user.sub,
          actorRole: user.role,
          metadata: { riderId: rider.id, offerId },
        },
      });
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'RIDER_ASSIGNED',
      orderId,
      riderId: rider.id,
      status: OrderStatus.READY,
    });

    return { accepted: true, offerId, orderId, riderId: rider.id };
  }

  async rejectOffer(offerId: string, user: AuthUser) {
    const rider = await this.prisma.rider.findUnique({ where: { userId: user.sub } });
    if (!rider) throw new NotFoundException('Rider profile not found');

    const offer = await this.prisma.offer.findUnique({ where: { id: offerId } });
    if (!offer) throw new NotFoundException('Offer not found');
    if (offer.riderId !== rider.id) {
      throw new ForbiddenException('Offer is not assigned to this rider');
    }

    const updated = await this.prisma.offer.updateMany({
      where: { id: offerId, riderId: rider.id, status: OfferStatus.PENDING },
      data: { status: OfferStatus.REJECTED },
    });

    if (updated.count === 0) {
      throw new ConflictException('Offer is no longer PENDING');
    }

    await this.dispatchQueue.add(
      'dispatch-order',
      { orderId: offer.orderId },
      { jobId: `dispatch-${offer.orderId}-${Date.now()}`, removeOnComplete: true },
    );

    return { rejected: true, offerId, orderId: offer.orderId };
  }
}
