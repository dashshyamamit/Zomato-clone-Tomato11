import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DISPATCH_QUEUE } from '../orders/orders.service';
import { DispatchProcessor } from './dispatch.processor';
import { DispatchSweeper } from './dispatch.sweeper';

@Module({
  imports: [BullModule.registerQueue({ name: DISPATCH_QUEUE })],
  providers: [DispatchProcessor, DispatchSweeper],
})
export class DispatchModule {}
