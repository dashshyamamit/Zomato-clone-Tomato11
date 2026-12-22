import { Body, Controller, Get, Post, UsePipes } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import {
  AuthService,
  EvalActorsDto,
  EvalActorsSchema,
  LoginDto,
  LoginSchema,
  RegisterDto,
  RegisterSchema,
} from './auth.service';

@ApiTags('Auth & Eval')
@Controller('api')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('auth/register')
  @ApiOperation({ summary: 'Register a new user (CUSTOMER, RESTAURANT, RIDER, ADMIN)' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'name', 'password', 'role'],
      properties: {
        email: { type: 'string', example: 'alice@example.com' },
        name: { type: 'string', example: 'Alice' },
        password: { type: 'string', example: 'secret123' },
        role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
      },
    },
  })
  @UsePipes(new ZodValidationPipe(RegisterSchema))
  register(@Body() body: RegisterDto) {
    return this.authService.register(body);
  }

  @Post('auth/login')
  @ApiOperation({ summary: 'Login and receive a JWT access token' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'password'],
      properties: {
        email: { type: 'string', example: 'alice@example.com' },
        password: { type: 'string', example: 'secret123' },
      },
    },
  })
  @UsePipes(new ZodValidationPipe(LoginSchema))
  login(@Body() body: LoginDto) {
    return this.authService.login(body);
  }

  @Post('eval/actors')
  @ApiOperation({ summary: 'Provision test actors with JWTs for evaluation and simulation' })
  @UsePipes(new ZodValidationPipe(EvalActorsSchema))
  provisionActors(@Body() body: EvalActorsDto) {
    return this.authService.provisionEvalActors(body);
  }

  @Get('eval/actors')
  @ApiOperation({ summary: 'List provisioned actors with fresh JWTs' })
  listActors() {
    return this.authService.listEvalActors();
  }
}
