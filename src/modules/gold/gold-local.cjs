// Run only against an isolated temporary database after migrations.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const url = new URL(process.env.DATABASE_URL);
assert.match(url.searchParams.get('host'), /^\/private\/tmp\/gold-local\.[A-Za-z0-9]+$/);
assert.equal(url.port, '56572');
Object.assign(process.env, { CPF_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const { GoldService, profileInput } = require('./gold.service');
const { encryptCpf } = require('../../common/crypto/cpf-crypto.util');
const db = new (require('@prisma/client').PrismaClient)();
const gold = new GoldService(db, { verifyPin: async (_, pin) => assert.equal(pin, '111111') });
(async () => {
  const actor = randomUUID();
  const org = async () =>
    (await db.organization.create({ data: { name: 'Empresa teste', cnpj: randomUUID() } })).id;
  const o = await org(),
    other = await org();
  await db.adminUser.create({
    data: {
      id: actor,
      name: 'Admin',
      email: actor + '@example.com',
      passwordHash: 'test',
      organizationId: o,
      role: 'OWNER',
    },
  });
  await assert.rejects(gold.company(other, actor));
  const employee = async (organizationId) =>
    db.membership.create({
      data: {
        organization: { connect: { id: organizationId } },
        type: 'EMPLOYEE',
        user: {
          create: {
            name: 'Nome Teste',
            cpfHash: randomUUID(),
            cpfEncrypted: encryptCpf('00000000000'),
          },
        },
      },
    });
  const a = await employee(o),
    b = await employee(o),
    c = await employee(other);
  for (const n of [30, 70])
    await db.coinBatch.create({
      data: {
        organizationId: o,
        status: 'PAID',
        remainingCoins: n,
        totalCoins: n,
        priceInCents: n * 100,
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
  const cheap = await db.coinBatch.create({
    data: {
      organizationId: o,
      status: 'PAID',
      totalCoins: 100,
      remainingCoins: 4,
      priceInCents: 9999,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  assert.equal((await gold.company(o, actor)).excluded, 4);
  const convert = (quantity) =>
    gold.move(o, actor, randomUUID(), {
      kind: 'CONVERT',
      quantity,
      centsPerGold: 100,
      coinsPerGold: 1,
    });
  await assert.rejects(convert(101));
  assert.equal((await gold.company(o, actor)).coins, 100);
  const done = await Promise.allSettled([convert(80), convert(80)]);
  assert.equal(done.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await gold.company(o, actor)).coins, 20);
  assert.equal(
    (await db.coinBatch.findUniqueOrThrow({ where: { id: cheap.id } })).remainingCoins,
    4,
  );
  assert.equal(await db.goldSource.count({ where: { batchId: cheap.id } }), 0);
  const give = (members, k = randomUUID()) =>
    gold.move(o, actor, k, { kind: 'DISTRIBUTE', quantity: 40, members, centsPerGold: 100 });
  await assert.rejects(give([a.id, c.id]));
  const k = randomUUID();
  assert.deepEqual(await give([a.id, b.id], k), await give([a.id, b.id], k));
  assert.equal((await gold.company(o, actor)).gold, 0);
  await assert.rejects(gold.wallet(c.userId, o));
  const save = (phone) =>
    gold.save(
      a.userId,
      profileInput.parse({
        organizationId: o,
        shareWithEmployer: true,
        name: 'Nome Teste',
        phone,
        pix: { type: 'PHONE' },
        transactionPin: '111111',
      }),
    );
  const credit = (await gold.wallet(a.userId, o)).history[0];
  assert.equal(credit.cents, 4000);
  const ref = { operationId: credit.operationId, membershipId: a.id };
  await assert.rejects(gold.details(o, actor, ref));
  assert.equal(
    profileInput.safeParse({
      organizationId: o,
      name: 'Nome Teste',
      phone: '11999999999',
      pix: { type: 'PHONE' },
      transactionPin: '111111',
    }).success,
    false,
  );
  const first = await save('11999999999');
  assert.equal((await gold.details(o, actor, ref)).value, '+5511999999999');
  assert.equal('cpf' in (await gold.details(o, actor, ref)), false);
  const otherLink = await db.membership.create({
    data: { userId: a.userId, organizationId: other, type: 'EMPLOYEE' },
  });
  assert.equal((await gold.wallet(a.userId, other)).profile, null);
  await assert.rejects(gold.details(o, actor, { ...ref, membershipId: otherLink.id }));
  await assert.rejects(gold.details(other, actor, ref));
  await gold.remove(a.userId, { organizationId: o, transactionPin: '111111' });
  await assert.rejects(gold.details(o, actor, ref));
  const latest = await save('11988888888');
  const pay = (version) => gold.paid(o, actor, { ...ref, version, confirmed: true });
  await assert.rejects(pay(first.version));
  const parallel = await Promise.allSettled([pay(latest.version), pay(latest.version)]);
  assert.equal(parallel.filter((v) => v.status === 'fulfilled').length, 1);
  await assert.rejects(gold.details(o, actor, ref));
  assert.ok((await gold.wallet(a.userId, o)).history[0].paidAt);
  // Exercise HTTP authorization and input validation using local-only session keys.
  const { Test } = require('@nestjs/testing');
  const { JwtModule, JwtService } = require('@nestjs/jwt');
  const { Module } = require('@nestjs/common');
  const { PrismaModule } = require('../../prisma/prisma.module');
  const { GoldModule } = require('./gold.module');
  const { UsersModule } = require('../users/users.module');
  const { TransactionPinService } = require('../users/transaction-pin.service');
  class LocalUsers {}
  Module({
    providers: [
      {
        provide: TransactionPinService,
        useValue: {
          verifyPin: async () => {
            throw Error('Unexpected PIN operation');
          },
        },
      },
    ],
    exports: [TransactionPinService],
  })(LocalUsers);
  const testing = await Test.createTestingModule({
    imports: [
      PrismaModule,
      JwtModule.register({ global: true, secret: randomBytes(32) }),
      GoldModule,
    ],
  })
    .overrideModule(UsersModule)
    .useModule(LocalUsers)
    .compile();
  const app = testing.createNestApplication();
  try {
    await app.init();
    const http = require('supertest')(app.getHttpServer());
    const jwt = app.get(JwtService);
    const bearer = (claims) => 'Bearer ' + jwt.sign(claims);
    const user = bearer({ sub: a.userId, type: 'user' });
    const manager = bearer({ type: 'admin', sub: actor, organizationId: o, role: 'OWNER' });
    const viewer = bearer({ type: 'admin', sub: actor, organizationId: o, role: 'VIEWER' });
    await http.get('/admin/gold').expect(401);
    await http.get('/admin/gold').set('Authorization', viewer).expect(403);
    await http.get('/admin/gold').set('Authorization', manager).expect(200);
    await http.get('/platform/gold').expect(404);
    await http.post('/gold/withdrawals').set('Authorization', user).send({}).expect(404);
    await http.post('/gold/profile').set('Authorization', user).send({}).expect(404);
    await http.post('/admin/gold/recipient').set('Authorization', viewer).send(ref).expect(403);
    await http
      .get('/gold/awards')
      .query({ organizationId: o })
      .set('Authorization', user)
      .expect(200);
    await http
      .get('/gold/awards')
      .query({ organizationId: other })
      .set('Authorization', bearer({ sub: b.userId, type: 'user' }))
      .expect(403);
    await http
      .post('/gold/registration')
      .set('Authorization', user)
      .send({ organizationId: o })
      .expect(400);
    console.log(
      'PASS consent, employee isolation, revocation, payment tracking, retired withdrawal routes, roles and award history',
    );
  } finally {
    await app.close();
  }
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
