import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { SupportAskDto, SupportAskSchema, SupportService } from './support.service';

@ApiTags('AI Support')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.CUSTOMER)
@Controller('api/support')
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Post('ask')
  @ApiOperation({ summary: 'Ask AI support about your order status, delay reason, and ETA' })
  ask(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(SupportAskSchema)) body: SupportAskDto,
  ) {
    return this.supportService.ask(user, body);
  }
}
