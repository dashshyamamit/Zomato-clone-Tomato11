import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { z } from 'zod';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../redis/redis.service';

export const PaymentWebhookSchema = z.object({
  eventId: z.string().min(1).max(200),
  orderId: z.string().uuid(),
  amountCents: z.number().int().positive(),
  status: z.enum(['SUCCEEDED', 'FAILED']).default('SUCCEEDED'),
});

export type PaymentWebhookDto = z.infer<typeof PaymentWebhookSchema>;

const MAX_TIMESTAMP_DRIFT_MS = 5 * 60 * 1000;

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  verifySignatureAndTimestamp(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
  ): void {
    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException('Missing raw request body for HMAC verification');
    }
    if (!signatureHeader || !timestampHeader) {
      throw new UnauthorizedException('Missing x-signature or x-timestamp header');
    }

    const parsedTs = Number(timestampHeader);
    if (!Number.isFinite(parsedTs)) {
      throw new UnauthorizedException('Invalid x-timestamp header');
    }

    // Support both epoch seconds and epoch milliseconds
    const tsMs = parsedTs < 1e12 ? parsedTs * 1000 : parsedTs;
    if (Math.abs(Date.now() - tsMs) > MAX_TIMESTAMP_DRIFT_MS) {
      throw new UnauthorizedException('Webhook timestamp is outside the 5-minute window');
    }

    const secret = this.config.get<string>('PAYMENT_WEBHOOK_SECRET', 'tomato-live-webhook-hmac-secret');
    const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const providedHex = signatureHeader.replace(/^sha256=/i, '').trim();

    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const providedBuf = Buffer.from(providedHex, 'hex');

    if (
      expectedBuf.length === 0 ||
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedException('Invalid webhook HMAC signature');
    }
  }

  async handleWebhook(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
    payload: unknown,
  ) {
    this.verifySignatureAndTimestamp(rawBody, signatureHeader, timestampHeader);

    const parsed = PaymentWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid payment webhook payload',
        details: parsed.error.flatten(),
      });
    }
    const dto = parsed.data;

    // Idempotent check on unique eventId
    const duplicate = await this.prisma.paymentEvent.findUnique({
      where: { eventId: dto.eventId },
    });
    if (duplicate) {
      return { received: true, duplicate: true, orderId: duplicate.orderId };
    }

    const order = await this.prisma.order.findUnique({ where: { id: dto.orderId } });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (dto.amountCents !== order.totalCents) {
      throw new BadRequestException(
        `Amount mismatch: expected ${order.totalCents}, received ${dto.amountCents}`,
      );
    }

    if (dto.status !== 'SUCCEEDED') {
      await this.prisma.paymentEvent.create({
        data: {
          eventId: dto.eventId,
          orderId: dto.orderId,
          amountCents: dto.amountCents,
          payload: dto as unknown as Prisma.InputJsonValue,
        },
      });
      return { received: true, paid: false, orderId: dto.orderId };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      try {
        await tx.paymentEvent.create({
          data: {
            eventId: dto.eventId,
            orderId: dto.orderId,
            amountCents: dto.amountCents,
            payload: dto as unknown as Prisma.InputJsonValue,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          return { duplicate: true };
        }
        throw err;
      }

      if (order.status === OrderStatus.PLACED) {
        await tx.order.update({
          where: { id: dto.orderId },
          data: { status: OrderStatus.PAID },
        });
        await tx.orderEvent.create({
          data: {
            orderId: dto.orderId,
            type: 'ORDER_PAID',
            status: OrderStatus.PAID,
            metadata: { eventId: dto.eventId, amountCents: dto.amountCents },
          },
        });
      }

      return { duplicate: false };
    });

    if (result.duplicate) {
      return { received: true, duplicate: true, orderId: dto.orderId };
    }

    await this.redis.publishOrderEvent(dto.orderId, {
      type: 'ORDER_PAID',
      orderId: dto.orderId,
      status: OrderStatus.PAID,
    });

    return { received: true, duplicate: false, paid: true, orderId: dto.orderId };
  }
}
