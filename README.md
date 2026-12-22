# Tomato Live

Real-time food delivery dispatch, atomic rider assignment, live SSE tracking, and AI order support.

## Stack

- **Backend (`backend/`)**: Node.js, TypeScript, NestJS (Fastify adapter), Prisma, BullMQ, ioredis, Zod, Swagger (`/docs`), Vitest
- **Database**: PostgreSQL 16 (transactions, row-level locks, partial unique index)
- **Cache / GEO / Queue / Pub-Sub**: Redis 7 (`GEOADD`/`GEOSEARCH`, `ZSET`, BullMQ, Pub/Sub)
- **Frontend (`frontend/`)**: React, TypeScript, Vite, Tailwind CSS

## Architecture

```text
Client ──> API (NestJS + Fastify) ──> PostgreSQL (orders, offers, payments, events)
              │          │
              │          └──> Redis (GEO, ZSET, BullMQ, Pub/Sub)
              │                          │
              │                   Dispatch Worker + Sweeper
              │                          │
Customer <── SSE (/api/orders/:id/stream) <── Redis Pub/Sub
```

## Cancellation Policy

- **Customer**: allowed only in `PLACED`
- **Restaurant**: allowed up to `ACCEPTED` (`PLACED`, `PAID`, `ACCEPTED`)
- **Admin**: allowed up to `READY` (`PLACED`, `PAID`, `ACCEPTED`, `READY`)
- **After pickup (`PICKED_UP` / `DELIVERED`)**: nobody can cancel

## Concurrency & Double-Assignment Prevention

1. **Single-transaction accept** (`RidersService.acceptOffer`):
   - Locks `orders` row first (`SELECT id FROM orders WHERE id = $1 FOR UPDATE`)
   - Conditionally updates `offers` (`status = 'PENDING' AND expires_at > clock_timestamp()`)
   - Conditionally assigns `orders.rider_id` (`status = 'READY' AND rider_id IS NULL`)
   - Conditionally increments `riders.active_count` (`active_count < capacity`)
   - Any `0` rows updated triggers `ROLLBACK` and returns `409 Conflict`
2. **Partial unique index**: `CREATE UNIQUE INDEX uq_offers_one_pending_per_order ON offers(order_id) WHERE status = 'PENDING';`
3. **Consistent lock order**: `orders` → `offers` → `riders` everywhere to avoid deadlocks.
4. **Sweeper (`DispatchSweeper`)**: Every 10s removes riders unseen for >60s from Redis GEO and re-queues `READY` orders with no rider and no active `PENDING` offer.

## Getting Started

1. Start PostgreSQL and Redis:
   ```bash
   docker compose up -d
   ```
2. Configure and run the backend:
   ```bash
   cd backend
   cp .env.example .env
   npm install
   npx prisma generate
   npx prisma migrate deploy
   npm run start:dev
   ```
   Swagger docs are served at `http://localhost:3001/docs`.
3. Run the frontend:
   ```bash
   cd frontend
   npm install
   npm run dev
   ```
4. Run unit & concurrency tests:
   ```bash
   cd backend
   npm test
   ```
5. Run the 200-order / 100-rider simulator (with backend + Postgres + Redis running):
   ```bash
   cd backend
   npm run simulate
   ```
