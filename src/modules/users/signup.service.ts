import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PipouService } from '../pipou/pipou.service';
import { PrismaService } from '../../prisma/prisma.service';
import { encryptCpf, hashCpf } from '../../common/crypto/cpf-crypto.util';
import { EMAIL_PORT, EmailPort } from '../../common/email/email.port';
import { hashPassword } from '../auth/password.util';
import { OTP_MAX_ATTEMPTS, OTP_TTL_MINUTES } from './users.constants';
import { generateOtpCode, hashOtpCode } from './otp.util';
import { RequestSignupInput } from './dto/request-signup.schema';
import { VerifySignupInput } from './dto/verify-signup.schema';
import { CpfNotInvitedException } from './exceptions/cpf-not-invited.exception';
import { OtpNotFoundException } from './exceptions/otp-not-found.exception';
import { OtpExpiredException } from './exceptions/otp-expired.exception';
import { OtpTooManyAttemptsException } from './exceptions/otp-too-many-attempts.exception';
import { OtpInvalidException } from './exceptions/otp-invalid.exception';
import { RequestMeta, UserTokenPair, UserTokenService } from './user-token.service';

/**
 * Nenhum método aqui loga CPF ou código OTP em claro — só cpfHash/ids quando necessário.
 *
 * Signup só existe como claim de um User PENDING_CLAIM (criado por uma distribuição — ver
 * módulo distributions). Sem conta pendente pra esse CPF (nunca existiu, ou já é ACTIVE —
 * já reivindicada antes), rejeita com CpfNotInvitedException: mesma exceção pros dois casos,
 * pra não vazar se o CPF já tem conta (mesmo princípio anti-enumeração do
 * PasswordRecoveryService — CPF não é tratado como segredo nessas etapas, só o login por
 * senha precisa ser totalmente genérico). organizationId/membershipType nunca vêm do body —
 * vêm das Memberships que a distribuição já criou, descobertas em verifyOtp. A senha definida
 * aqui (verifyOtp) já sai a conta ACTIVE com ela pronta — ver LoginService.
 */
@Injectable()
export class SignupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userTokenService: UserTokenService,
    @Inject(EMAIL_PORT) private readonly emailPort: EmailPort,
    private readonly pipou: PipouService,
  ) {}

  async requestOtp(input: RequestSignupInput): Promise<{ expiresAt: Date }> {
    const cpfHash = hashCpf(input.cpf);
    const existingUser = await this.prisma.user.findUnique({ where: { cpfHash } });

    if (!existingUser || existingUser.status !== 'PENDING_CLAIM') {
      throw new CpfNotInvitedException();
    }

    const employeeContact = await this.employeeContact(existingUser.id, input.cpf);
    return this.createOtp(employeeContact ? { cpf: input.cpf, ...employeeContact } : input);
  }

  async requestFirstAccess(cpf: string): Promise<{ expiresAt: Date }> {
    const user = await this.prisma.user.findUnique({ where: { cpfHash: hashCpf(cpf) } });
    if (!user || user.status !== 'PENDING_CLAIM') throw new CpfNotInvitedException();
    const contact = await this.employeeContact(user.id, cpf);
    if (!contact) throw this.missingEmployeeContact();
    return this.createOtp({ cpf, ...contact });
  }

  private async employeeContact(userId: string, cpf: string) {
    const memberships = await this.prisma.membership.findMany({
      where: { userId, OR: [{ type: 'EMPLOYEE' }, { externalRef: { startsWith: 'pipou:' } }] },
      select: { status: true, departedAt: true, organization: { select: { cnpj: true, status: true } } },
    });
    if (!memberships.length) return null;

    const companies = [...new Set(memberships.filter(m => m.status === 'ACTIVE' && !m.departedAt && m.organization.status === 'ACTIVE').map(m => m.organization.cnpj))];
    const contacts = (await Promise.all(companies.map(cnpj => this.pipou.activationContact(cnpj, cpf))))
      .filter((contact): contact is NonNullable<typeof contact> => contact !== null);
    if (!contacts.length || new Set(contacts.map(contact => contact.email)).size !== 1) {
      throw this.missingEmployeeContact();
    }
    return contacts[0];
  }

  private missingEmployeeContact() {
    return new ConflictException({
      code: 'EMPLOYEE_CONTACT_UNAVAILABLE',
      message: 'Não foi possível confirmar seu e-mail cadastrado no Pipou. Procure o RH da sua empresa para atualizar o cadastro.',
    });
  }

  private async createOtp(input: RequestSignupInput): Promise<{ expiresAt: Date }> {
    const cpfHash = hashCpf(input.cpf);
    const rawCode = generateOtpCode();
    const codeHash = hashOtpCode(rawCode);
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    await this.prisma.userSignupRequest.deleteMany({ where: { cpfHash, consumedAt: null } });

    await this.prisma.userSignupRequest.create({
      data: {
        cpfEncrypted: encryptCpf(input.cpf),
        cpfHash,
        name: input.name,
        phone: input.phone,
        email: input.email,
        codeHash,
        expiresAt,
      },
    });

    await this.emailPort.send({
      to: input.email,
      subject: 'Seu código de verificação',
      text: `Seu código é ${rawCode}. Válido por ${OTP_TTL_MINUTES} minutos.`,
    });

    return { expiresAt };
  }

  async verifyOtp(input: VerifySignupInput, meta: RequestMeta = {}): Promise<UserTokenPair> {
    const cpfHash = hashCpf(input.cpf);
    const pending = await this.prisma.userSignupRequest.findFirst({
      where: { cpfHash, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!pending) {
      throw new OtpNotFoundException();
    }

    if (pending.expiresAt < new Date()) {
      throw new OtpExpiredException();
    }

    if (pending.attempts >= OTP_MAX_ATTEMPTS) {
      throw new OtpTooManyAttemptsException();
    }

    const codeHash = hashOtpCode(input.code);

    if (codeHash !== pending.codeHash) {
      const updated = await this.prisma.userSignupRequest.update({
        where: { id: pending.id },
        data: { attempts: { increment: 1 } },
      });

      if (updated.attempts >= OTP_MAX_ATTEMPTS) {
        throw new OtpTooManyAttemptsException();
      }
      throw new OtpInvalidException();
    }

    const claimant = await this.prisma.user.findUnique({ where: { cpfHash } });
    if (!claimant || claimant.status !== 'PENDING_CLAIM') throw new CpfNotInvitedException();
    const contact = await this.employeeContact(claimant.id, input.cpf);
    if (contact && contact.email !== pending.email.trim().toLowerCase()) {
      throw this.missingEmployeeContact();
    }

    // argon2 é CPU-bound — hasheia fora da transação pra não segurar a conexão do banco
    // presa esperando o hash.
    const passwordHash = await hashPassword(input.password);

    const { userId } = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findUnique({ where: { cpfHash: pending.cpfHash } });

      // Estado pode ter mudado entre requestOtp e verify (ex.: claim concluído por outro
      // canal nesse meio-tempo) — trata igual a "não convidado", mesmo guard equivalente do
      // PasswordRecoveryService entre requestOtp/confirm.
      if (!existingUser || existingUser.status !== 'PENDING_CLAIM') {
        throw new CpfNotInvitedException();
      }

      // O código foi confirmado no contato autorizado; a ativação e consumo do código
      // são atômicos, mesmo quando duas confirmações chegam simultaneamente.
      if (!contact && await tx.membership.count({
        where: { userId: existingUser.id, OR: [{ type: 'EMPLOYEE' }, { externalRef: { startsWith: 'pipou:' } }] },
      })) throw this.missingEmployeeContact();
      const consumed = await tx.userSignupRequest.updateMany({
        where: { id: pending.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: OTP_MAX_ATTEMPTS } },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) throw new OtpNotFoundException();
      const updated = await tx.user.updateMany({
        where: { id: existingUser.id, status: 'PENDING_CLAIM' },
        data: { name: contact?.name ?? pending.name, phone: pending.phone, email: contact?.email ?? pending.email, status: 'ACTIVE', passwordHash },
      });
      if (updated.count !== 1) throw new CpfNotInvitedException();
      const user = existingUser;

      // Prova o CPF uma vez só, não um vínculo específico — ativa TODAS as memberships
      // pendentes desse CPF de uma vez (podem ser de mais de uma organização, se mais de uma
      // empresa distribuiu antes do claim). Memberships já existem, criadas pelas
      // distribuições; só garante Wallet em cada uma. Se garantir a Wallet de QUALQUER
      // membership falhar, a transação inteira reverte — nenhuma é promovida (nem o User
      // volta a ACTIVE), exatamente como um claim parcial não pode acontecer.
      const memberships = await tx.membership.findMany({ where: { userId: user.id } });
      for (const membership of memberships) {
        await this.ensureWalletForMembership(tx, membership.id);
      }

      return { userId: user.id };
    });

    return this.userTokenService.issueTokenPair(userId, meta);
  }

  private async ensureWalletForMembership(tx: Prisma.TransactionClient, membershipId: string): Promise<void> {
    const existingWallet = await tx.wallet.findUnique({ where: { membershipId } });
    if (!existingWallet) {
      await tx.wallet.create({ data: { membershipId } });
    }
  }
}
