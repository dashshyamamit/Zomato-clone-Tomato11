import { Module } from '@nestjs/common';
import { TrackingModule } from '../tracking/tracking.module';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({
  imports: [TrackingModule],
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}
