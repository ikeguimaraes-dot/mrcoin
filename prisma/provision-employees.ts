import { PrismaClient } from '@prisma/client';
import { encryptCpf, hashCpf } from '../src/common/crypto/cpf-crypto.util';
import { directoryResponseSchema, employeeIdentitySchema } from '../src/modules/pipou/pipou.schema';

type Directory = (data: Record<string, unknown>) => Promise<unknown>;

async function request(data: Record<string, unknown>) {
  const { PIPOU_DIRECTORY_URL: url, PIPOU_DIRECTORY_KEY: key, PIPOU_DIRECTORY_ANON_KEY: anon } = process.env;
  if (!url || !key || !anon || new URL(url).protocol !== 'https:') throw new Error('PIPOU_CONFIG');
  const res = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + anon, 'x-mrcoin-directory-key': key },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('PIPOU_HTTP_' + res.status);
  return res.json();
}

function validCpf(cpf: string) {
  if (/^(\d)\1+$/.test(cpf)) return false;
  return [9, 10].every(n => {
    const sum = [...cpf.slice(0, n)].reduce((total, digit, i) => total + Number(digit) * (n + 1 - i), 0);
    return ((sum * 10) % 11) % 10 === Number(cpf[n]);
  });
}

// Simulação por padrão. Não cria créditos nem redefine senhas, vínculos ou saldos.
export async function provision(db: PrismaClient, apply = false, directory: Directory = request) {
  const totals = { apply, companies: 0, invalid: 0, existing: 0, conflicts: 0, newAccounts: 0, newMemberships: 0 };
  const companies = await db.organization.findMany({ where: { status: 'ACTIVE' }, select: { id: true, cnpj: true } });
  for (const { id: organizationId, cnpj } of companies) {
    if (!/^\d{14}$/.test(cnpj)) continue;
    let offset = 0;
    const employees = new Map<string, ReturnType<typeof employeeIdentitySchema.parse> | null>();
    for (;;) {
      const page = directoryResponseSchema.parse(await directory({ action: 'list', cnpj, offset, limit: 100 }));
      if (!page.matched) break;
      if (!offset) totals.companies++;
      for (const item of page.items) {
        if (!item.canReward) { totals.invalid++; continue; }
        const employee = employeeIdentitySchema.parse(await directory({ action: 'resolve', cnpj, employeeId: item.id }));
        if (employee.id !== item.id) throw new Error('IDENTITY_MISMATCH');
        if (!validCpf(employee.cpf)) { totals.invalid++; continue; }
        const hash = hashCpf(employee.cpf);
        employees.set(hash, employees.has(hash) ? null : employee);
      }
      if (page.nextOffset == null) break;
      if (page.nextOffset <= offset) throw new Error('INVALID_PAGE');
      offset = page.nextOffset;
    }
    for (const [cpfHash, employee] of employees) {
      if (!employee) { totals.conflicts++; continue; }
      const externalRef = 'pipou:' + employee.id;
      const result = await db.$transaction(async tx => {
        const user = await tx.user.findUnique({ where: { cpfHash }, select: { id: true, status: true } });
        if (user?.status === 'DELETED') return 'conflicts';
        const links = await tx.membership.findMany({
          where: { organizationId, OR: [{ externalRef }, ...(user ? [{ userId: user.id }] : [])] },
        });
        if (links.length) {
          const link = links[0];
          if (links.length !== 1 || !link || link.userId !== user?.id || link.status !== 'ACTIVE' ||
              link.departedAt || link.type !== 'EMPLOYEE' || (link.externalRef && link.externalRef !== externalRef)) return 'conflicts';
          return 'existing';
        }
        if (apply) {
          const owner = user ?? await tx.user.create({ data: {
            name: employee.name, cpfHash, cpfEncrypted: encryptCpf(employee.cpf), status: 'PENDING_CLAIM',
          } });
          await tx.membership.create({ data: {
            organizationId, userId: owner.id, type: 'EMPLOYEE', externalRef, wallet: { create: {} },
          } });
        }
        return user ? 'newMemberships' : 'newAccounts';
      }, { isolationLevel: 'Serializable' });
      totals[result]++;
    }
  }
  return totals;
}

if (require.main === module) {
  const db = new PrismaClient();
  provision(db, process.argv.slice(2).join(' ') === '--apply')
    .then(result => console.log(result))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : '';
      console.error(/^(PIPOU_CONFIG|PIPOU_HTTP_\d+|IDENTITY_MISMATCH|INVALID_PAGE)$/.test(message) ? message : 'Falha na sincronização. Confira a configuração e execute novamente.');
      process.exitCode = 1;
    }).finally(() => db.$disconnect());
}
