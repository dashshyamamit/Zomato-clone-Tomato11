import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus } from '@prisma/client';
import { z } from 'zod';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { PrismaService } from '../database/prisma.service';
import { RedisService, RIDERS_SEEN_KEY } from '../redis/redis.service';
import { TrackingService } from '../tracking/tracking.service';

export type DelayReason =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_SLOW'
  | 'NO_RIDER'
  | 'RIDER_OFFLINE'
  | 'ON_TIME';

export const SupportAskSchema = z.object({
  orderId: z.string().uuid(),
  question: z.string().min(1).max(500),
});

export type SupportAskDto = z.infer<typeof SupportAskSchema>;

export interface DelayClassificationInput {
  status: OrderStatus;
  acceptedAt: Date | null;
  readyAt: Date | null;
  prepMinutes: number;
  riderId: string | null;
  riderLastSeenMs: number | null;
  nowMs?: number;
}

/**
 * Deterministic delay classifier — code decides the reason, never the LLM.
 */
export function classifyDelayReason(input: DelayClassificationInput): DelayReason {
  const now = input.nowMs ?? Date.now();

  if (input.status === OrderStatus.DELIVERED || input.status === OrderStatus.CANCELLED) {
    return 'ON_TIME';
  }

  if (input.status === OrderStatus.PLACED) {
    return 'PAYMENT_PENDING';
  }

  if (input.status === OrderStatus.PAID || input.status === OrderStatus.ACCEPTED) {
    if (input.acceptedAt) {
      const elapsedMin = (now - input.acceptedAt.getTime()) / 60_000;
      if (elapsedMin > input.prepMinutes + 5) {
        return 'RESTAURANT_SLOW';
      }
    }
    return 'ON_TIME';
  }

  if (input.status === OrderStatus.READY && !input.riderId) {
    return 'NO_RIDER';
  }

  if (input.riderId && input.riderLastSeenMs !== null && now - input.riderLastSeenMs > 60_000) {
    return 'RIDER_OFFLINE';
  }

  return 'ON_TIME';
}

const TEMPLATE_REPLIES: Record<DelayReason, (status: string, etaMinutes: number) => string> = {
  PAYMENT_PENDING: () =>
    'Your order is currently waiting for payment confirmation. Once payment succeeds, the restaurant will be notified immediately.',
  RESTAURANT_SLOW: (_status, eta) =>
    `The restaurant is taking a little longer than usual to prepare your order. Updated estimated arrival is in about ${eta} minutes.`,
  NO_RIDER: (_status, eta) =>
    `Your food is ready! We are currently matching a nearby rider for pickup. Estimated arrival is about ${eta} minutes.`,
  RIDER_OFFLINE: (_status, eta) =>
    `Your rider's live location hasn't updated in the last minute. We are monitoring the handoff; estimated arrival is about ${eta} minutes.`,
  ON_TIME: (status, eta) => {
    if (status === OrderStatus.DELIVERED) {
      return 'Your order has been delivered. Enjoy your meal!';
    }
    if (status === OrderStatus.CANCELLED) {
      return 'Your order was cancelled. If you were charged, any applicable refund will be processed shortly.';
    }
    const unit = eta === 1 ? 'minute' : 'minutes';
    return `Your order is currently ${status} and progressing on schedule. Estimated arrival is in about ${eta} ${unit}.`;
  },
};

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly trackingService: TrackingService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Scoped tool: get_order (restricted to the authenticated customer).
   */
  private async toolGetOrder(orderId: string, customerId: string) {
    return this.prisma.order.findFirst({
      where: { id: orderId, customerId },
      include: { restaurant: true, rider: true },
    });
  }

  /**
   * Scoped tool: get_timeline (restricted to the authenticated customer).
   */
  private async toolGetTimeline(orderId: string, customerId: string) {
    return this.prisma.orderEvent.findMany({
      where: { orderId, order: { customerId } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async ask(user: AuthUser, dto: SupportAskDto) {
    const order = await this.toolGetOrder(dto.orderId, user.sub);
    if (!order) {
      return {
        status: 'NOT_FOUND',
        delayReason: 'ON_TIME' as DelayReason,
        etaMinutes: 0,
        reply: 'We could not find that order under your account.',
        source: 'template' as const,
      };
    }

    const [timeline, eta] = await Promise.all([
      this.toolGetTimeline(dto.orderId, user.sub),
      this.trackingService.getEta(dto.orderId, user),
    ]);

    let riderLastSeenMs: number | null = null;
    if (order.riderId) {
      const score = await this.redis.client.zscore(RIDERS_SEEN_KEY, order.riderId);
      riderLastSeenMs = score ? Number(score) : 0;
    }

    const delayReason = classifyDelayReason({
      status: order.status,
      acceptedAt: order.acceptedAt,
      readyAt: order.readyAt,
      prepMinutes: order.prepMinutes,
      riderId: order.riderId,
      riderLastSeenMs,
    });

    const apiKey = this.config.get<string>('OPENAI_API_KEY', '');
    if (apiKey) {
      try {
        const llmReply = await this.callLlm(apiKey, {
          question: dto.question,
          status: order.status,
          delayReason,
          etaMinutes: eta.etaMinutes,
          restaurantName: order.restaurant.name,
          timelineCount: timeline.length,
        });
        if (llmReply) {
          return {
            status: order.status,
            delayReason,
            etaMinutes: eta.etaMinutes,
            reply: llmReply,
            source: 'llm' as const,
          };
        }
      } catch (err) {
        this.logger.warn(`LLM support fallback triggered: ${(err as Error).message}`);
      }
    }

    return {
      status: order.status,
      delayReason,
      etaMinutes: eta.etaMinutes,
      reply: TEMPLATE_REPLIES[delayReason](order.status, eta.etaMinutes),
      source: 'template' as const,
    };
  }

  private async callLlm(
    apiKey: string,
    context: {
      question: string;
      status: string;
      delayReason: DelayReason;
      etaMinutes: number;
      restaurantName: string;
      timelineCount: number;
    },
  ): Promise<string | null> {
    const model = this.config.get<string>('OPENAI_MODEL', 'gpt-4o-mini');
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 180,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato Live customer support. Explain the order status and delay reason concisely and politely using ONLY the provided facts. Do not invent ETAs or statuses.',
          },
          {
            role: 'user',
            content: JSON.stringify(context),
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) return null;
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() ?? null;
  }
}
