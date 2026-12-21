import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RegisterDeviceInput } from './dto/register-device.schema';
import { SAFE_DEVICE_SELECT, SafeDevice } from './safe-device.util';

@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService) {}

  register(userId: string, input: RegisterDeviceInput): Promise<SafeDevice> {
    return this.prisma.$transaction(async (tx) => {
      // A mesma instalação/token só recebe notificações da conta atual.
      const locks = [`device:${input.fingerprint}`, ...(input.pushToken ? [`push:${input.pushToken}`] : [])].sort();
      for (const lock of locks) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
      }
      await tx.device.updateMany({
        where: {
          NOT: { userId, fingerprint: input.fingerprint },
          OR: [
            { fingerprint: input.fingerprint },
            ...(input.pushToken ? [{ pushToken: input.pushToken }] : []),
          ],
        },
        data: { pushToken: null },
      });
      return tx.device.upsert({
        where: { userId_fingerprint: { userId, fingerprint: input.fingerprint } },
        create: { userId, fingerprint: input.fingerprint, pushToken: input.pushToken },
        update: { pushToken: input.pushToken ?? null },
        select: SAFE_DEVICE_SELECT,
      });
    });
  }
}
