import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { HealthService, HealthStatus } from './health.service';
import { HealthResponseDto } from './dto/health-response.schema';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Status da API e da conexão com o banco' })
  @ApiOkResponse({ type: HealthResponseDto, description: 'API e banco operacionais' })
  @ApiServiceUnavailableResponse({ type: HealthResponseDto, description: 'Banco indisponível' })
  async check(@Res({ passthrough: true }) response: Response): Promise<HealthStatus> {
    const health = await this.healthService.check();
    if (health.status !== 'ok') response.status(HttpStatus.SERVICE_UNAVAILABLE);
    return health;
  }
}
