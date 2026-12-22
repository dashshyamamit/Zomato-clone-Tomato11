import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { z } from 'zod';
import { PrismaService } from '../database/prisma.service';

export const RegisterSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(100),
  password: z.string().min(6).max(128),
  role: z.nativeEnum(UserRole),
  restaurantName: z.string().min(1).max(100).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const EvalActorsSchema = z.object({
  customers: z.number().int().min(0).max(50).default(1),
  restaurants: z.number().int().min(0).max(50).default(1),
  riders: z.number().int().min(0).max(200).default(2),
  admins: z.number().int().min(0).max(10).default(1),
});

export type RegisterDto = z.infer<typeof RegisterSchema>;
export type LoginDto = z.infer<typeof LoginSchema>;
export type EvalActorsDto = z.infer<typeof EvalActorsSchema>;

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) {
      throw new ConflictException('Email already registered');
    }

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: dto.email,
          name: dto.name,
          passwordHash: hashPassword(dto.password),
          role: dto.role,
        },
      });

      if (dto.role === UserRole.RESTAURANT) {
        await tx.restaurant.create({
          data: {
            ownerId: created.id,
            name: dto.restaurantName ?? `${dto.name}'s Kitchen`,
            lat: dto.lat ?? 12.9716,
            lng: dto.lng ?? 77.5946,
          },
        });
      } else if (dto.role === UserRole.RIDER) {
        await tx.rider.create({
          data: {
            userId: created.id,
            name: dto.name,
            capacity: dto.capacity ?? 2,
          },
        });
      }

      return created;
    });

    const token = await this.signUserToken(user);
    return { user: this.sanitizeUser(user), accessToken: token };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user || !verifyPassword(dto.password, user.passwordHash)) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const token = await this.signUserToken(user);
    return { user: this.sanitizeUser(user), accessToken: token };
  }

  /**
   * Provisions deterministic actors (customers, restaurants, riders, admins) with JWTs
   * for automated evaluation and simulator runs.
   */
  async provisionEvalActors(dto: EvalActorsDto) {
    const batchTag = Date.now().toString(36);
    const defaultPassHash = hashPassword('EvalPass123!');

    const customers: Array<Record<string, unknown>> = [];
    const restaurants: Array<Record<string, unknown>> = [];
    const riders: Array<Record<string, unknown>> = [];
    const admins: Array<Record<string, unknown>> = [];

    for (let i = 1; i <= dto.customers; i++) {
      const user = await this.prisma.user.create({
        data: {
          email: `eval-customer-${batchTag}-${i}@tomato.local`,
          name: `Eval Customer ${i}`,
          passwordHash: defaultPassHash,
          role: UserRole.CUSTOMER,
        },
      });
      customers.push({ ...this.sanitizeUser(user), accessToken: await this.signUserToken(user) });
    }

    for (let i = 1; i <= dto.restaurants; i++) {
      const user = await this.prisma.user.create({
        data: {
          email: `eval-restaurant-${batchTag}-${i}@tomato.local`,
          name: `Eval Restaurant ${i}`,
          passwordHash: defaultPassHash,
          role: UserRole.RESTAURANT,
        },
      });
      const restaurant = await this.prisma.restaurant.create({
        data: {
          ownerId: user.id,
          name: `Tomato Kitchen #${i}`,
          lat: 12.9716 + (i - 1) * 0.005,
          lng: 77.5946 + (i - 1) * 0.005,
          prepMinutes: 12,
        },
      });
      restaurants.push({
        ...this.sanitizeUser(user),
        restaurantId: restaurant.id,
        lat: restaurant.lat,
        lng: restaurant.lng,
        accessToken: await this.signUserToken(user),
      });
    }

    for (let i = 1; i <= dto.riders; i++) {
      const user = await this.prisma.user.create({
        data: {
          email: `eval-rider-${batchTag}-${i}@tomato.local`,
          name: `Eval Rider ${i}`,
          passwordHash: defaultPassHash,
          role: UserRole.RIDER,
        },
      });
      const rider = await this.prisma.rider.create({
        data: {
          userId: user.id,
          name: `Rider #${i}`,
          capacity: 2,
        },
      });
      riders.push({
        ...this.sanitizeUser(user),
        riderId: rider.id,
        capacity: rider.capacity,
        accessToken: await this.signUserToken(user),
      });
    }

    for (let i = 1; i <= dto.admins; i++) {
      const user = await this.prisma.user.create({
        data: {
          email: `eval-admin-${batchTag}-${i}@tomato.local`,
          name: `Eval Admin ${i}`,
          passwordHash: defaultPassHash,
          role: UserRole.ADMIN,
        },
      });
      admins.push({ ...this.sanitizeUser(user), accessToken: await this.signUserToken(user) });
    }

    return { customers, restaurants, riders, admins };
  }

  async listEvalActors() {
    const users = await this.prisma.user.findMany({
      include: { restaurant: true, rider: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return Promise.all(
      users.map(async (u) => ({
        ...this.sanitizeUser(u),
        restaurantId: u.restaurant?.id ?? null,
        riderId: u.rider?.id ?? null,
        accessToken: await this.signUserToken(u),
      })),
    );
  }

  private async signUserToken(user: { id: string; email: string; name: string; role: UserRole }) {
    return this.jwtService.signAsync({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });
  }

  private sanitizeUser(user: { id: string; email: string; name: string; role: UserRole; createdAt: Date }) {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      createdAt: user.createdAt,
    };
  }
}
