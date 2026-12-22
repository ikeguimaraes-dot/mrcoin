import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { databaseTable } from '../../../common/database/table-reference.util';
import { hashPassword } from '../../auth/password.util';
import { EmailAlreadyInUseException } from '../../organizations/exceptions/email-already-in-use.exception';
import { CreateOrganizationAdminInput } from './dto/organization-access.schema';

const ADMIN_SELECT = {
  id: true,
  organizationId: true,
  name: true,
  email: true,
  role: true,
  status: true,
  mfaEnabled: true,
  lastLoginAt: true,
} satisfies Prisma.AdminUserSelect;

@Injectable()
export class PlatformOrganizationAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async list(organizationId: string) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!organization) throw new NotFoundException();

    const [admins, pendingInvites] = await Promise.all([
      this.prisma.adminUser.findMany({
        where: { organizationId },
        select: ADMIN_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.adminInvite.findMany({
        where: { organizationId, acceptedAt: null, revokedAt: null },
        select: { id: true, email: true, role: true, expiresAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);
    return { admins, pendingInvites };
  }

  async resetInitialPassword(platformAdminId: string, organizationId: string, adminId: string, password: string, ip?: string) {
    const passwordHash = await hashPassword(password);
    return this.prisma.$transaction(async tx => {
      const actor = await tx.platformAdmin.findUnique({ where: { id: platformAdminId }, select: { status: true } });
      if (actor?.status !== 'ACTIVE') throw new ForbiddenException();
      const admin = await tx.adminUser.findFirst({
        where: { id: adminId, organizationId, status: 'ACTIVE', organization: { status: 'ACTIVE' } },
        select: ADMIN_SELECT,
      });
      if (!admin) throw new NotFoundException();
      const updated = await tx.adminUser.updateMany({
        where: { id: adminId, organizationId, status: 'ACTIVE', mfaEnabled: false, lastLoginAt: null },
        data: {
          passwordHash, mustChangePassword: true, mfaSecret: null,
          initialPasswordExpiresAt: password === '123456' ? new Date(Date.now() + 24 * 60 * 60 * 1000) : null,
        },
      });
      if (updated.count !== 1) throw new ConflictException({
        code: 'ADMIN_ALREADY_ACTIVATED', message: 'Este administrador já ativou o acesso. A recuperação exige outro fluxo.',
      });
      await tx.refreshToken.updateMany({ where: { adminUserId: adminId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.platformAdminAuditLog.create({
        data: { platformAdminId, action: 'ORGANIZATION_ADMIN_INITIAL_PASSWORD_RESET', payload: { organizationId, adminUserId: adminId }, ip: ip ?? 'unknown' },
      });
      return tx.adminUser.findUniqueOrThrow({ where: { id: adminId }, select: ADMIN_SELECT });
    });
  }

  async create(platformAdminId: string, organizationId: string, input: CreateOrganizationAdminInput, ip?: string) {
    const { name, email, role } = input;
    const passwordHash = await hashPassword(input.password);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const organizations = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT status::text AS status FROM ${databaseTable('Organization')} WHERE id = ${organizationId} FOR UPDATE
        `;
        const organization = organizations[0];
        if (!organization) throw new NotFoundException();
        if (organization.status !== 'ACTIVE') {
          throw new ConflictException({ code: 'ORGANIZATION_INACTIVE', message: 'Cadastre o acesso somente em uma empresa ativa.' });
        }
        const actor = await tx.platformAdmin.findUnique({ where: { id: platformAdminId }, select: { status: true } });
        if (actor?.status !== 'ACTIVE') throw new ForbiddenException();
        const existing = await tx.adminUser.findUnique({ where: { email }, select: { id: true } });
        if (existing) throw new EmailAlreadyInUseException();

        const otherInvite = await tx.adminInvite.findFirst({
          where: {
            email, organizationId: { not: organizationId }, acceptedAt: null, revokedAt: null,
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        });
        if (otherInvite) {
          throw new ConflictException({ code: 'EMAIL_INVITED_ELSEWHERE', message: 'Este e-mail tem convite vigente de outra empresa.' });
        }

        const admin = await tx.adminUser.create({
          data: { organizationId, name, email, role, passwordHash, mustChangePassword: true },
          select: ADMIN_SELECT,
        });
        // O login direto substitui o convite pendente do mesmo e-mail nesta empresa.
        const revoked = await tx.adminInvite.updateMany({
          where: { organizationId, email, acceptedAt: null, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.platformAdminAuditLog.create({
          data: {
            platformAdminId,
            action: 'ORGANIZATION_ADMIN_CREATED',
            payload: { organizationId, adminUserId: admin.id, email, role, revokedInvites: revoked.count },
            ip: ip ?? 'unknown',
          },
        });
        return admin;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new EmailAlreadyInUseException();
      }
      throw error;
    }
  }
}
