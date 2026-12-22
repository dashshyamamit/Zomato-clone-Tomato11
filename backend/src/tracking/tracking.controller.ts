import { Controller, Get, MessageEvent, Param, ParseUUIDPipe, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { TrackingService } from './tracking.service';

@ApiTags('Tracking & ETA')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/orders')
export class TrackingController {
  constructor(private readonly trackingService: TrackingService) {}

  @Get(':id/eta')
  @ApiOperation({ summary: 'Get real-time ETA breakdown for an order' })
  getEta(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.trackingService.getEta(id, user);
  }

  @Sse(':id/stream')
  @ApiOperation({ summary: 'Stream live order status and rider location pings over SSE' })
  streamOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<Observable<MessageEvent>> {
    return this.trackingService.streamOrder(id, user);
  }
}
