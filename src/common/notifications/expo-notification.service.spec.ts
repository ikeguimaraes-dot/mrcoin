import { Job, Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { ExpoNotificationProcessor } from './expo-notification.service';
import { SendNotificationParams } from './notification.port';

const device = { id: 'device', pushToken: 'ExponentPushToken[example]', updatedAt: new Date(), fingerprint: 'fingerprint' };

function harness(ownerId = device.id) {
  const prisma = {
    device: {
      findMany: jest.fn().mockResolvedValue([device]),
      findFirst: jest.fn().mockResolvedValue({ id: ownerId }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const processor = new ExpoNotificationProcessor(prisma as unknown as PrismaService, queue as unknown as Queue);
  const job = { name: 'send', data: { userId: 'user', title: 'Coins recebidos', body: 'private amount' } } as Job<SendNotificationParams>;
  return { prisma, queue, processor, job };
}

afterEach(() => jest.restoreAllMocks());

it('envia aviso sem dados privados e agenda a verificação do ticket', async () => {
  const { processor, job, queue } = harness();
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ status: 'ok', id: 'ticket' }] })));
  await processor.process(job);
  const request = fetchMock.mock.calls[0]?.[1];
  expect(request?.body).toContain(device.pushToken);
  expect(request?.body).not.toContain('private amount');
  expect(queue.add).toHaveBeenCalledWith('receipt', expect.objectContaining({ ticketId: 'ticket', deviceId: device.id }), expect.any(Object));
});

it('não envia para um token que pertence à conta de outro usuário', async () => {
  const { processor, job } = harness('other-device');
  const fetchMock = jest.spyOn(global, 'fetch');
  await processor.process(job);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('invalida token rejeitado pelo Expo sem eliminar um registro atualizado', async () => {
  const { processor, job, prisma } = harness();
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }],
  })));
  await processor.process(job);
  expect(prisma.device.updateMany).toHaveBeenCalledWith({
    where: { id: device.id, updatedAt: device.updatedAt }, data: { pushToken: null },
  });
});
