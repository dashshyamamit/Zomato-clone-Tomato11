import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { LocationPingDto, LocationPingSchema, RidersService } from './riders.service';

@ApiTags('Riders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.RIDER)
@Controller('api/riders')
export class RidersController {
  constructor(private readonly ridersService: RidersService) {}

  @Post('location')
  @ApiOperation({ summary: 'Update rider location in Redis GEO and seen ZSET' })
  pingLocation(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(LocationPingSchema)) body: LocationPingDto,
  ) {
    return this.ridersService.pingLocation(user, body);
  }

  @Get('offers')
  @ApiOperation({ summary: 'List pending delivery offers for the authenticated rider' })
  listOffers(@CurrentUser() user: AuthUser) {
    return this.ridersService.listMyOffers(user);
  }

  @Post('offers/:offerId/accept')
  @ApiOperation({ summary: 'Atomically accept a pending delivery offer' })
  acceptOffer(@Param('offerId', ParseUUIDPipe) offerId: string, @CurrentUser() user: AuthUser) {
    return this.ridersService.acceptOffer(offerId, user);
  }

  @Post('offers/:offerId/reject')
  @ApiOperation({ summary: 'Reject a pending delivery offer and trigger re-dispatch' })
  rejectOffer(@Param('offerId', ParseUUIDPipe) offerId: string, @CurrentUser() user: AuthUser) {
    return this.ridersService.rejectOffer(offerId, user);
  }
}
