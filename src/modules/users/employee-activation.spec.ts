import { PrismaClient } from '@prisma/client';
import { provision } from '../../../prisma/provision-employees';
import { SignupService } from './signup.service';
import { employeeActivationSchema } from './dto/verify-signup.schema';
import { PrismaService } from '../../prisma/prisma.service';
import { UserTokenService } from './user-token.service';
import { verifyPassword } from '../auth/password.util';

const cpf = '52998224725';
const input = { cpf, initialPassword: '123456' as const, password: 'MinhaSenhaForte!74' };

it('exige senha inicial e senha pessoal válida', () => {
  expect(employeeActivationSchema.safeParse(input).success).toBe(true);
  const missing = employeeActivationSchema.safeParse({});
  expect(JSON.stringify(missing)).not.toContain(input.initialPassword);
  for (const change of [{ initialPassword: '999999' }, { password: '123456' }, { password: cpf }, { password: '12345678' }]) {
    expect(employeeActivationSchema.safeParse({ ...input, ...change }).success).toBe(false);
  }
});

it('ativa uma vez sem e-mail e não libera sessão se a atualização perder a corrida', async () => {
  const send = jest.fn();
  const issueTokenPair = jest.fn();
  const updateMany = jest.fn<Promise<{ count: number }>, [{ where: unknown; data: { passwordHash: string } }]>().mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
  const tx = {
    user: { updateMany }, userSignupRequest: { deleteMany: jest.fn() },
    membership: { findMany: jest.fn().mockResolvedValue([{ id: 'link' }]) },
    wallet: { findUnique: jest.fn().mockResolvedValue({ id: 'wallet' }), create: jest.fn() },
  };
  const db = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'user' }) },
    $transaction: (fn: (client: typeof tx) => Promise<void>) => fn(tx),
  };
  const service = new SignupService(db as unknown as PrismaService, { issueTokenPair } as unknown as UserTokenService, { send });
  await service.activateEmployee(input);
  const { where, data } = updateMany.mock.calls[0]![0];
  expect(where).toMatchObject({ status: 'PENDING_CLAIM', passwordHash: null, memberships: { some: {
    type: 'EMPLOYEE', departedAt: null, status: 'ACTIVE', organization: { status: 'ACTIVE' },
  } } });
  expect(await verifyPassword(data.passwordHash, input.password)).toBe(true);
  expect(await verifyPassword(data.passwordHash, input.initialPassword)).toBe(false);
  await expect(service.activateEmployee(input)).rejects.toThrow();
  expect(issueTokenPair).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(tx.wallet.create).not.toHaveBeenCalled();
});

it('simula, importa sem créditos e evita duplicação na segunda execução', async () => {
  const employee = { id: 'b6dcff12-48e3-49e5-82e0-fe5aa33d4a80', name: 'Teste', cpf };
  const directory = ({ action }: Record<string, unknown>) => Promise.resolve(action === 'resolve' ? employee : {
    matched: true, total: 1, items: [{ ...employee, canReward: true, jobTitle: '', unit: '', department: null }],
  });
  const user = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'user' }) };
  const membership = { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() };
  const tx = { user, membership };
  const db = {
    organization: { findMany: () => Promise.resolve([{ id: 'org', cnpj: '12345678901234' }]) },
    $transaction: (fn: (client: typeof tx) => Promise<void>) => fn(tx),
  } as unknown as PrismaClient;
  expect((await provision(db, false, directory)).newAccounts).toBe(1);
  expect(user.create).not.toHaveBeenCalled();
  await provision(db, true, directory);
  expect(user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'PENDING_CLAIM' }) as unknown });
  expect(membership.create).toHaveBeenCalledWith({ data: expect.objectContaining({ wallet: { create: {} } }) as unknown });
  user.findUnique.mockResolvedValue({ id: 'user', status: 'ACTIVE' });
  membership.findMany.mockResolvedValue([{ userId: 'user', status: 'ACTIVE', type: 'EMPLOYEE' }]);
  expect((await provision(db, true, directory)).existing).toBe(1);
  expect(user.create).toHaveBeenCalledTimes(1);
  expect(membership.create).toHaveBeenCalledTimes(1);
});
