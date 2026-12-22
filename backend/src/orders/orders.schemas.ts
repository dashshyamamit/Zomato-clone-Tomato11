import { z } from 'zod';

export const OrderItemSchema = z.object({
  name: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unitPriceCents: z.number().int().min(1),
});

export const CreateOrderSchema = z.object({
  restaurantId: z.string().uuid(),
  items: z.array(OrderItemSchema).min(1).max(50),
  deliveryLat: z.number().min(-90).max(90),
  deliveryLng: z.number().min(-180).max(180),
});

export const CancelOrderSchema = z.object({
  reason: z.string().max(300).optional(),
});

export type CreateOrderDto = z.infer<typeof CreateOrderSchema>;
export type CancelOrderDto = z.infer<typeof CancelOrderSchema>;
