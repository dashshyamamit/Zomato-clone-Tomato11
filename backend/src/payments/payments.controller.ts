import { Body, Controller, Headers, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';

interface RawBodyRequest {
  rawBody?: Buffer;
}

@ApiTags('Payments')
@Controller('api/payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'HMAC-verified idempotent payment webhook' })
  @ApiHeader({ name: 'x-signature', required: true, description: 'HMAC-SHA256 hex digest of raw body' })
  @ApiHeader({ name: 'x-timestamp', required: true, description: 'Unix timestamp (sec or ms)' })
  handleWebhook(
    @Req() req: RawBodyRequest,
    @Headers('x-signature') signature: string | undefined,
    @Headers('x-timestamp') timestamp: string | undefined,
    @Body() body: unknown,
  ) {
    return this.paymentsService.handleWebhook(req.rawBody, signature, timestamp, body);
  }
}
