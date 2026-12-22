import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_SEEN_KEY = 'riders:seen';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  public readonly client: Redis;
  private readonly publisher: Redis;

  constructor(private readonly config: ConfigService) {
    const redisUrl = this.config.get<string>('REDIS_URL');
    const host = this.config.get<string>('REDIS_HOST', 'localhost');
    const port = Number(this.config.get<string>('REDIS_PORT', '6379'));

    this.client = redisUrl
      ? new Redis(redisUrl, { maxRetriesPerRequest: null })
      : new Redis({ host, port, maxRetriesPerRequest: null });
    this.publisher = redisUrl
      ? new Redis(redisUrl, { maxRetriesPerRequest: null })
      : new Redis({ host, port, maxRetriesPerRequest: null });

    this.client.on('error', (err) => this.logger.error(`Redis client error: ${err.message}`));
    this.publisher.on('error', (err) => this.logger.error(`Redis publisher error: ${err.message}`));
  }

  createSubscriber(): Redis {
    const redisUrl = this.config.get<string>('REDIS_URL');
    if (redisUrl) {
      return new Redis(redisUrl, { maxRetriesPerRequest: null });
    }
    const host = this.config.get<string>('REDIS_HOST', 'localhost');
    const port = Number(this.config.get<string>('REDIS_PORT', '6379'));
    return new Redis({ host, port, maxRetriesPerRequest: null });
  }

  async updateRiderLocation(riderId: string, lat: number, lng: number, timestampMs = Date.now()): Promise<void> {
    const pipeline = this.client.pipeline();
    pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    pipeline.zadd(RIDERS_SEEN_KEY, timestampMs, riderId);
    await pipeline.exec();
  }

  async findNearestRiders(
    lng: number,
    lat: number,
    radiusKm = 15,
    count = 30,
    maxStaleMs = 60_000,
  ): Promise<Array<{ riderId: string; distanceKm: number }>> {
    const raw = (await this.client.geosearch(
      RIDERS_GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      count,
      'WITHDIST',
    )) as Array<[string, string]>;

    if (!raw || raw.length === 0) return [];

    const cutoff = Date.now() - maxStaleMs;
    const pipeline = this.client.pipeline();
    for (const [riderId] of raw) {
      pipeline.zscore(RIDERS_SEEN_KEY, riderId);
    }
    const seenResults = await pipeline.exec();

    const active: Array<{ riderId: string; distanceKm: number }> = [];
    raw.forEach(([riderId, distStr], idx) => {
      const scoreVal = seenResults?.[idx]?.[1];
      const lastSeen = scoreVal ? Number(scoreVal) : 0;
      if (lastSeen >= cutoff) {
        active.push({ riderId, distanceKm: Number(distStr) });
      }
    });

    return active;
  }

  async removeStaleRiders(maxStaleMs = 60_000): Promise<string[]> {
    const cutoff = Date.now() - maxStaleMs;
    const staleIds = await this.client.zrangebyscore(RIDERS_SEEN_KEY, '-inf', cutoff);
    if (staleIds.length === 0) return [];

    const pipeline = this.client.pipeline();
    pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
    pipeline.zrem(RIDERS_SEEN_KEY, ...staleIds);
    await pipeline.exec();
    return staleIds;
  }

  orderChannel(orderId: string): string {
    return `order:${orderId}:events`;
  }

  async publishOrderEvent(orderId: string, event: Record<string, unknown>): Promise<void> {
    await this.publisher.publish(
      this.orderChannel(orderId),
      JSON.stringify({ ...event, timestamp: new Date().toISOString() }),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([this.client.quit(), this.publisher.quit()]);
  }
}
