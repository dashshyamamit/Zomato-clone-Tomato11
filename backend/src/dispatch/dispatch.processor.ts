import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { OfferStatus, OrderStatus, Prisma } from '@prisma/client';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../database/prisma.service';
import { DISPATCH_QUEUE } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';

const OFFER_TTL_MS = 30_000;

interface DispatchOrderPayload {
  orderId: string;
}

interface ExpireOfferPayload {
  offerId: string;
  orderId: string;
}

@Processor(DISPATCH_QUEUE)
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<DispatchOrderPayload | ExpireOfferPayload>): Promise<void> {
    if (job.name === 'dispatch-order') {
      await this.handleDispatchOrder((job.data as DispatchOrderPayload).orderId);
      return;
    }
    if (job.name === 'expire-offer') {
      const { offerId, orderId } = job.data as ExpireOfferPayload;
      await this.handleExpireOffer(offerId, orderId);
    }
  }

  async handleDispatchOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });

    if (!order || order.status !== OrderStatus.READY || order.riderId !== null) {
      return;
    }

    // Ensure no live PENDING offer already exists
    const existingPending = await this.prisma.offer.findFirst({
      where: {
        orderId,
        status: OfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
    });
    if (existingPending) {
      return;
    }

    // Find nearest active riders from Redis GEO
    const candidates = await this.redis.findNearestRiders(
      order.restaurant.lng,
      order.restaurant.lat,
      20,
      50,
    );
    if (candidates.length === 0) {
      this.logger.debug(`No nearby active riders for order ${orderId}; sweeper will retry`);
      return;
    }

    const candidateIds = candidates.map((c) => c.riderId);

    // Exclude riders who already received an offer for this order
    const priorOffers = await this.prisma.offer.findMany({
      where: { orderId },
      select: { riderId: true },
    });
    const triedSet = new Set(priorOffers.map((o) => o.riderId));

    const eligibleRiders = await this.prisma.rider.findMany({
      where: {
        id: { in: candidateIds.filter((id) => !triedSet.has(id)) },
      },
      select: { id: true, capacity: true, activeCount: true },
    });

    const freeMap = new Map(
      eligibleRiders
        .filter((r) => r.activeCount < r.capacity)
        .map((r) => [r.id, r]),
    );

    const chosen = candidates.find((c) => freeMap.has(c.riderId));
    if (!chosen) {
      this.logger.debug(`All nearby riders busy or already offered for order ${orderId}`);
      return;
    }

    const expiresAt = new Date(Date.now() + OFFER_TTL_MS);

    try {
      const offer = await this.prisma.offer.create({
        data: {
          orderId,
          riderId: chosen.riderId,
          status: OfferStatus.PENDING,
          expiresAt,
        },
      });

      await this.dispatchQueue.add(
        'expire-offer',
        { offerId: offer.id, orderId },
        {
          delay: OFFER_TTL_MS,
          jobId: `expire-${offer.id}`,
          removeOnComplete: true,
          removeOnFail: 100,
        },
      );

      await this.redis.publishOrderEvent(orderId, {
        type: 'OFFER_CREATED',
        orderId,
        offerId: offer.id,
        riderId: chosen.riderId,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (err) {
      // Unique partial index prevents duplicate PENDING offer under race
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return;
      }
      throw err;
    }
  }

  async handleExpireOffer(offerId: string, orderId: string): Promise<void> {
    const result = await this.prisma.offer.updateMany({
      where: { id: offerId, status: OfferStatus.PENDING },
      data: { status: OfferStatus.EXPIRED },
    });

    if (result.count > 0) {
      await this.redis.publishOrderEvent(orderId, {
        type: 'OFFER_EXPIRED',
        orderId,
        offerId,
      });

      await this.dispatchQueue.add(
        'dispatch-order',
        { orderId },
        {
          jobId: `dispatch-${orderId}-retry-${Date.now()}`,
          removeOnComplete: true,
          removeOnFail: 100,
        },
      );
    }
  }
}
