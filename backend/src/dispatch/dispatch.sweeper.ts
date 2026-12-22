import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OfferStatus, OrderStatus } from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../database/prisma.service';
import { DISPATCH_QUEUE } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';

@Injectable()
export class DispatchSweeper {
  private readonly logger = new Logger(DispatchSweeper.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  /**
   * Runs every 10 seconds to:
   * 1) Remove riders unseen for >60s from Redis GEO/ZSET
   * 2) Expire any overdue PENDING offers whose delayed job might have missed
   * 3) Re-queue READY orders that have no assigned rider and no active PENDING offer
   */
  @Cron(CronExpression.EVERY_10_SECONDS)
  async sweep(): Promise<void> {
    const removed = await this.redis.removeStaleRiders(60_000);
    if (removed.length > 0) {
      this.logger.debug(`Removed ${removed.length} stale riders from Redis GEO`);
    }

    // Safety net: expire any PENDING offers past expires_at
    await this.prisma.offer.updateMany({
      where: {
        status: OfferStatus.PENDING,
        expiresAt: { lte: new Date() },
      },
      data: { status: OfferStatus.EXPIRED },
    });

    // Find READY orders with no rider and no active PENDING offer
    const stuckOrders = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.READY,
        riderId: null,
        offers: {
          none: {
            status: OfferStatus.PENDING,
          },
        },
      },
      select: { id: true },
      take: 100,
    });

    if (stuckOrders.length > 0) {
      await Promise.all(
        stuckOrders.map((order) =>
          this.dispatchQueue.add(
            'dispatch-order',
            { orderId: order.id },
            {
              jobId: `sweep-${order.id}-${Math.floor(Date.now() / 10000)}`,
              removeOnComplete: true,
              removeOnFail: 100,
            },
          ),
        ),
      );
    }
  }
}
