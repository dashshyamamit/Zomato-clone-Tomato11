import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import {
  CancelOrderDto,
  CancelOrderSchema,
  CreateOrderDto,
  CreateOrderSchema,
} from './orders.schemas';
import { OrdersService } from './orders.service';

@ApiTags('Orders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post()
  @Roles(UserRole.CUSTOMER)
  @ApiOperation({ summary: 'Create a new order (idempotent via Idempotency-Key)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  createOrder(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body(new ZodValidationPipe(CreateOrderSchema)) body: CreateOrderDto,
  ) {
    return this.ordersService.createOrder(user, idempotencyKey, body);
  }

  @Get()
  @ApiOperation({ summary: 'List orders visible to the authenticated actor' })
  listOrders(@CurrentUser() user: AuthUser) {
    return this.ordersService.listOrders(user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get order details and timeline' })
  getOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.getOrderForUser(id, user);
  }

  @Post(':id/accept')
  @Roles(UserRole.RESTAURANT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Restaurant accepts a PAID order' })
  acceptOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.acceptByRestaurant(id, user);
  }

  @Post(':id/ready')
  @Roles(UserRole.RESTAURANT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Restaurant marks order READY and triggers rider dispatch' })
  markReady(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.markReadyByRestaurant(id, user);
  }

  @Post(':id/pickup')
  @Roles(UserRole.RIDER, UserRole.ADMIN)
  @ApiOperation({ summary: 'Assigned rider marks order PICKED_UP' })
  markPickup(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.markPickedUpByRider(id, user);
  }

  @Post(':id/deliver')
  @Roles(UserRole.RIDER, UserRole.ADMIN)
  @ApiOperation({ summary: 'Assigned rider marks order DELIVERED and frees capacity' })
  markDelivered(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.markDeliveredByRider(id, user);
  }

  @Post(':id/cancel')
  @Roles(UserRole.CUSTOMER, UserRole.RESTAURANT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Cancel an order (subject to role-based status rules)' })
  cancelOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CancelOrderSchema)) body: CancelOrderDto,
  ) {
    return this.ordersService.cancelOrder(id, user, body);
  }
}
