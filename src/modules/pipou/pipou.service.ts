import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { Env } from '../../config/env.schema';
import { DistributionsService } from '../distributions/distributions.service';
import { directoryResponseSchema, DirectoryQuery, employeeIdentitySchema, RewardEmployeeInput, RewardGroupInput } from './pipou.schema';

@Injectable()
export class PipouService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly distributions: DistributionsService,
  ) {}

  async list(organizationId: string, adminUserId: string, query: DirectoryQuery) {
    const cnpj = await this.authorizedCompany(organizationId, adminUserId);
    const result = await this.request({ action: 'list', cnpj, ...query });
    const parsed = directoryResponseSchema.safeParse(result);
    if (!parsed.success) throw this.unavailable();
    return parsed.data;
  }

  async reward(organizationId: string, adminUserId: string, employeeId: string, input: RewardEmployeeInput, key: string) {
    const cnpj = await this.authorizedCompany(organizationId, adminUserId, true);
    const result = await this.request({ action: 'resolve', cnpj, employeeId });
    const parsed = employeeIdentitySchema.safeParse(result);
    if (!parsed.success || parsed.data.id !== employeeId) throw this.unavailable();

    const distribution = {
      cpf: parsed.data.cpf, name: parsed.data.name, membershipType: 'EMPLOYEE' as const,
      externalRef: `pipou:${employeeId}`, ...input,
    };
    const idempotencyKey = `pipou:${key}`;
    try {
      return await this.distributions.distributeIndividual(organizationId, adminUserId, distribution, idempotencyKey);
    } catch (error) {
      // O pedido já confirmado sob concorrência deve retornar o mesmo resultado.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const existing = await this.prisma.distribution.findUnique({ where: { idempotencyKey }, select: { id: true } });
      if (!existing) throw error;
      return this.distributions.distributeIndividual(organizationId, adminUserId, distribution, idempotencyKey);
    }
  }

  async rewardGroup(organizationId: string, adminUserId: string, input: RewardGroupInput, key: string) {
    const cnpj = await this.authorizedCompany(organizationId, adminUserId, true);
    const operationKey = `pipou-group:${key}`;
    const { employeeIds, ...recognition } = input;
    const refs = employeeIds.map(id => `pipou:${id}`);
    const replay = () => this.distributions.replayGroup(organizationId, operationKey, refs, recognition);
    const existing = await replay();
    if (existing) return existing;

    const employees = await Promise.all(employeeIds.map(async employeeId => {
      const result = await this.request({ action: 'resolve', cnpj, employeeId });
      const parsed = employeeIdentitySchema.safeParse(result);
      if (!parsed.success || parsed.data.id !== employeeId) throw this.unavailable();
      return {
        cpf: parsed.data.cpf,
        name: parsed.data.name,
        externalRef: `pipou:${employeeId}`,
        membershipType: 'EMPLOYEE' as const,
        ...recognition,
      };
    }));

    try {
      return await this.distributions.distributeGroup(organizationId, adminUserId, employees, recognition, operationKey);
    } catch (error) {
      // A resposta pode ter sido perdida ou outro pedido com a mesma chave pode ter concluído.
      const completed = await replay();
      if (completed) return completed;
      throw error;
    }
  }

  async activationContact(cnpj: string, cpf: string) {
    try {
      const response = await this.request({ action: 'activation', cnpj, cpf });
      const parsed = employeeIdentitySchema.extend({ email: z.string().trim().email() }).safeParse(response);
      if (!parsed.success || parsed.data.cpf !== cpf) throw this.unavailable();
      return { name: parsed.data.name, email: parsed.data.email.toLowerCase() };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof UnprocessableEntityException) return null;
      throw error;
    }
  }

  private async authorizedCompany(organizationId: string, adminUserId: string, reward = false): Promise<string> {
    const admin = await this.prisma.adminUser.findFirst({
      where: { id: adminUserId, organizationId, status: 'ACTIVE', organization: { status: 'ACTIVE' },
        ...(reward ? { role: { in: ['OWNER', 'MANAGER'] } } : {}) },
      select: { organization: { select: { cnpj: true } } },
    });
    if (!admin) throw new ForbiddenException();
    return admin.organization.cnpj;
  }

  private async request(body: Record<string, unknown>): Promise<unknown> {
    const url = this.config.get('PIPOU_DIRECTORY_URL', { infer: true });
    const anonKey = this.config.get('PIPOU_DIRECTORY_ANON_KEY', { infer: true });
    const key = this.config.get('PIPOU_DIRECTORY_KEY', { infer: true });
    if (!url || !anonKey || !key) throw this.unavailable();

    const result = await fetch(url, {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${anonKey}`, 'x-mrcoin-directory-key': key,
      },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (!result) throw this.unavailable();
    if (result.status === 404) throw new NotFoundException({ code: 'EMPLOYEE_NOT_AVAILABLE', message: 'Colaborador não encontrado ou inativo nesta empresa.' });
    if (result.status === 422) throw new UnprocessableEntityException({ code: 'EMPLOYEE_MISSING_CPF', message: 'O colaborador precisa ter o CPF válido no Pipou.' });
    if (!result.ok) throw this.unavailable();
    const data: unknown = await result.json().catch(() => { throw this.unavailable(); });
    return data;
  }

  private unavailable() {
    return new ServiceUnavailableException({ code: 'PIPOU_UNAVAILABLE', message: 'O diretório do Pipou está temporariamente indisponível. Tente novamente.' });
  }
}
