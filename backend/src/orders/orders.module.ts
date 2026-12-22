import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { DISPATCH_QUEUE, OrdersService } from './orders.service';

@Module({
  imports: [BullModule.registerQueue({ name: DISPATCH_QUEUE })],
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService, BullModule],
})
export class OrdersModule {}
