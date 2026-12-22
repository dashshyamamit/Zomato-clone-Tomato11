import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, Prisma, UserRole } from '@prisma/client';
import { Queue } from 'bullmq';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { CancelOrderDto, CreateOrderDto } from './orders.schemas';

export const DISPATCH_QUEUE = 'dispatch';

/**
 * Defines which role can cancel an order in each status.
 * - Customer: only PLACED
 * - Restaurant: up to ACCEPTED (PLACED, PAID, ACCEPTED)
 * - Admin: up to READY (PLACED, PAID, ACCEPTED, READY)
 * - Nobody after PICKED_UP
 */
export function canCancelInStatus(role: UserRole, status: OrderStatus): boolean {
  switch (role) {
    case UserRole.CUSTOMER:
      return status === OrderStatus.PLACED;
    case UserRole.RESTAURANT:
      return (
        status === OrderStatus.PLACED ||
        status === OrderStatus.PAID ||
        status === OrderStatus.ACCEPTED
      );
    case UserRole.ADMIN:
      return (
        status === OrderStatus.PLACED ||
        status === OrderStatus.PAID ||
        status === OrderStatus.ACCEPTED ||
        status === OrderStatus.READY
      );
    default:
      return false;
  }
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
  ) {}

  async createOrder(user: AuthUser, idempotencyKey: string, dto: CreateOrderDto) {
    if (!idempotencyKey || idempotencyKey.trim().length < 4) {
      throw new BadRequestException('Idempotency-Key header is required (min 4 chars)');
    }

    const existing = await this.prisma.order.findUnique({
      where: { idempotencyKey },
      include: { restaurant: true },
    });
    if (existing) {
      if (existing.customerId !== user.sub) {
        throw new ConflictException('Idempotency-Key already used by another customer');
      }
      return existing;
    }

    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: dto.restaurantId },
    });
    if (!restaurant) {
      throw new NotFoundException('Restaurant not found');
    }

    const totalCents = dto.items.reduce(
      (sum, item) => sum + item.quantity * item.unitPriceCents,
      0,
    );

    const order = await this.prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          idempotencyKey,
          customerId: user.sub,
          restaurantId: restaurant.id,
          status: OrderStatus.PLACED,
          items: dto.items as unknown as Prisma.InputJsonValue,
          totalCents,
          deliveryLat: dto.deliveryLat,
          deliveryLng: dto.deliveryLng,
          prepMinutes: restaurant.prepMinutes,
        },
        include: { restaurant: true },
      });

      await tx.orderEvent.create({
        data: {
          orderId: created.id,
          type: 'ORDER_PLACED',
          status: OrderStatus.PLACED,
          actorId: user.sub,
          actorRole: user.role,
          metadata: { totalCents },
        },
      });

      return created;
    });

    await this.redis.publishOrderEvent(order.id, {
      type: 'ORDER_PLACED',
      orderId: order.id,
      status: order.status,
    });

    return order;
  }

  async listOrders(user: AuthUser) {
    if (user.role === UserRole.ADMIN) {
      return this.prisma.order.findMany({
        include: { restaurant: true, rider: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
    }
    if (user.role === UserRole.RESTAURANT) {
      const restaurant = await this.prisma.restaurant.findUnique({ where: { ownerId: user.sub } });
      if (!restaurant) return [];
      return this.prisma.order.findMany({
        where: { restaurantId: restaurant.id },
        include: { restaurant: true, rider: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
    }
    if (user.role === UserRole.RIDER) {
      const rider = await this.prisma.rider.findUnique({ where: { userId: user.sub } });
      if (!rider) return [];
      return this.prisma.order.findMany({
        where: { riderId: rider.id },
        include: { restaurant: true, rider: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
    }
    return this.prisma.order.findMany({
      where: { customerId: user.sub },
      include: { restaurant: true, rider: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async getOrderForUser(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: true,
        rider: true,
        events: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (user.role === UserRole.CUSTOMER && order.customerId !== user.sub) {
      throw new ForbiddenException('You can only view your own orders');
    }
    if (user.role === UserRole.RESTAURANT && order.restaurant.ownerId !== user.sub) {
      throw new ForbiddenException('Order belongs to another restaurant');
    }
    if (user.role === UserRole.RIDER && order.rider?.userId !== user.sub) {
      throw new ForbiddenException('Order is not assigned to you');
    }

    return order;
  }

  async acceptByRestaurant(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (user.role !== UserRole.ADMIN && order.restaurant.ownerId !== user.sub) {
      throw new ForbiddenException('Order belongs to another restaurant');
    }
    if (order.status === OrderStatus.PLACED) {
      throw new ConflictException('Cannot accept unpaid order');
    }
    if (order.status !== OrderStatus.PAID) {
      throw new ConflictException(`Order cannot be accepted from status ${order.status}`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.ACCEPTED, acceptedAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'ORDER_ACCEPTED',
          status: OrderStatus.ACCEPTED,
          actorId: user.sub,
          actorRole: user.role,
        },
      });
      return next;
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'ORDER_ACCEPTED',
      orderId,
      status: updated.status,
    });

    return updated;
  }

  async markReadyByRestaurant(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (user.role !== UserRole.ADMIN && order.restaurant.ownerId !== user.sub) {
      throw new ForbiddenException('Order belongs to another restaurant');
    }
    if (order.status !== OrderStatus.ACCEPTED) {
      throw new ConflictException(`Order must be ACCEPTED before READY (current: ${order.status})`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.READY, readyAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'ORDER_READY',
          status: OrderStatus.READY,
          actorId: user.sub,
          actorRole: user.role,
        },
      });
      return next;
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'ORDER_READY',
      orderId,
      status: updated.status,
    });

    await this.dispatchQueue.add(
      'dispatch-order',
      { orderId },
      { jobId: `dispatch-${orderId}-${Date.now()}`, removeOnComplete: true, removeOnFail: 100 },
    );

    return updated;
  }

  async markPickedUpByRider(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { rider: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.rider || (user.role !== UserRole.ADMIN && order.rider.userId !== user.sub)) {
      throw new ForbiddenException('Order is not assigned to this rider');
    }
    if (order.status !== OrderStatus.READY) {
      throw new ConflictException(`Order must be READY before PICKED_UP (current: ${order.status})`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.PICKED_UP, pickedUpAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'ORDER_PICKED_UP',
          status: OrderStatus.PICKED_UP,
          actorId: user.sub,
          actorRole: user.role,
        },
      });
      return next;
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'ORDER_PICKED_UP',
      orderId,
      status: updated.status,
    });

    return updated;
  }

  async markDeliveredByRider(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { rider: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.rider || (user.role !== UserRole.ADMIN && order.rider.userId !== user.sub)) {
      throw new ForbiddenException('Order is not assigned to this rider');
    }
    if (order.status !== OrderStatus.PICKED_UP) {
      throw new ConflictException(`Order must be PICKED_UP before DELIVERED (current: ${order.status})`);
    }

    const riderId = order.rider.id;
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.DELIVERED, deliveredAt: new Date() },
      });

      // Free one capacity slot for the rider
      await tx.$executeRaw`
        UPDATE riders
        SET active_count = GREATEST(0, active_count - 1), updated_at = clock_timestamp()
        WHERE id = ${riderId}::uuid
      `;

      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'ORDER_DELIVERED',
          status: OrderStatus.DELIVERED,
          actorId: user.sub,
          actorRole: user.role,
        },
      });

      return next;
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'ORDER_DELIVERED',
      orderId,
      status: updated.status,
    });

    return updated;
  }

  async cancelOrder(orderId: string, user: AuthUser, dto: CancelOrderDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });
    if (!order) throw new NotFoundException('Order not found');

    if (user.role === UserRole.CUSTOMER && order.customerId !== user.sub) {
      throw new ForbiddenException('You can only cancel your own orders');
    }
    if (user.role === UserRole.RESTAURANT && order.restaurant.ownerId !== user.sub) {
      throw new ForbiddenException('Order belongs to another restaurant');
    }

    if (!canCancelInStatus(user.role, order.status)) {
      throw new ConflictException(
        `Role ${user.role} cannot cancel an order in status ${order.status}`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;

      // Expire any pending offer
      await tx.$executeRaw`
        UPDATE offers
        SET status = 'EXPIRED'::"OfferStatus", updated_at = clock_timestamp()
        WHERE order_id = ${orderId}::uuid AND status = 'PENDING'::"OfferStatus"
      `;

      if (order.riderId) {
        await tx.$executeRaw`
          UPDATE riders
          SET active_count = GREATEST(0, active_count - 1), updated_at = clock_timestamp()
          WHERE id = ${order.riderId}::uuid
        `;
      }

      const next = await tx.order.update({
        where: { id: orderId },
        data: {
          status: OrderStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: dto.reason ?? `Cancelled by ${user.role}`,
        },
      });

      await tx.orderEvent.create({
        data: {
          orderId,
          type: 'ORDER_CANCELLED',
          status: OrderStatus.CANCELLED,
          actorId: user.sub,
          actorRole: user.role,
          metadata: { reason: next.cancelReason },
        },
      });

      return next;
    });

    await this.redis.publishOrderEvent(orderId, {
      type: 'ORDER_CANCELLED',
      orderId,
      status: updated.status,
      reason: updated.cancelReason,
    });

    return updated;
  }
}
