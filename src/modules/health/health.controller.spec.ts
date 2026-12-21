import { Response } from 'express';
import { HealthController } from './health.controller';
import { HealthService, HealthStatus } from './health.service';

it('retorna HTTP 503 quando o banco não está disponível', async () => {
  const health: HealthStatus = { status: 'error', db: 'error', timestamp: new Date().toISOString() };
  const controller = new HealthController({ check: () => Promise.resolve(health) } as HealthService);
  const response = { status: jest.fn() } as unknown as Response;
  await expect(controller.check(response)).resolves.toEqual(health);
  expect(response.status).toHaveBeenCalledWith(503);
});
