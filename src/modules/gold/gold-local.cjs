// Run only against an isolated temporary database after migrations.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const url = new URL(process.env.DATABASE_URL);
assert.match(url.searchParams.get('host'), /^\/private\/tmp\/gold-local\.[A-Za-z0-9]+$/);
assert.equal(url.port, '56572');
Object.assign(process.env, { CPF_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const { GoldService, profileInput, decisionInput } = require('./gold.service');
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
        name: 'Nome Teste',
        phone,
        pix: { type: 'PHONE' },
        transactionPin: '111111',
      }),
    );
  let p = await save('11999999999');
  const request = (quantity, k = randomUUID()) =>
    gold.request(a.userId, k, {
      quantity,
      organizationId: o,
      version: p.version,
      transactionPin: '111111',
      centsPerGold: 100,
    });
  await assert.rejects(request(41));
  const reqKey = randomUUID();
  const [w, w2] = await Promise.all([request(25, reqKey), request(25, reqKey)]);
  assert.equal(w.id, w2.id);
  assert.equal((await gold.wallet(a.userId, o)).history[0].cents, 2500);
  await assert.rejects(request(10));
  const wallet = () => gold.wallet(a.userId, o);
  assert.equal((await wallet()).gold, 15);
  const operator = async () =>
    (
      await db.platformAdmin.create({
        data: {
          name: 'Teste',
          email: randomUUID() + '@example.com',
          passwordHash: 'test',
          mfaEnabled: true,
        },
      })
    ).id;
  const admin = await operator(),
    second = await operator();
  await assert.rejects(gold.queue(actor));
  // Exercise HTTP authorization and input validation using local-only session keys.
  const { Test } = require('@nestjs/testing');
  const { JwtModule, JwtService } = require('@nestjs/jwt');
  const { Module } = require('@nestjs/common');
  const { PrismaModule } = require('../../prisma/prisma.module');
  const { GoldModule } = require('./gold.module');
  const { UsersModule } = require('../users/users.module');
  const { PlatformAdminModule } = require('../platform-admin/platform-admin.module');
  const { TransactionPinService } = require('../users/transaction-pin.service');
  const { PLATFORM_JWT_SERVICE } = require('../platform-admin/platform-jwt.token');
  const platformJwt = new JwtService({ secret: randomBytes(32) });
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
  class LocalPlatform {}
  Module({
    providers: [{ provide: PLATFORM_JWT_SERVICE, useValue: platformJwt }],
    exports: [PLATFORM_JWT_SERVICE],
  })(LocalPlatform);
  const testing = await Test.createTestingModule({
    imports: [
      PrismaModule,
      JwtModule.register({ global: true, secret: randomBytes(32) }),
      GoldModule,
    ],
  })
    .overrideModule(UsersModule)
    .useModule(LocalUsers)
    .overrideModule(PlatformAdminModule)
    .useModule(LocalPlatform)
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
    await http.get('/platform/gold').set('Authorization', manager).expect(401);
    await http
      .get('/platform/gold')
      .set('Authorization', 'Bearer ' + platformJwt.sign({ sub: admin, type: 'platform_admin' }))
      .expect(200);
    await http.get('/gold').query({ organizationId: o }).set('Authorization', user).expect(200);
    await http.get('/gold').query({ organizationId: other }).set('Authorization', user).expect(403);
    await http
      .post('/gold/withdrawals')
      .set('Authorization', user)
      .send({ quantity: -1 })
      .expect(400);
    console.log('PASS HTTP guards, tenant boundary and validation');
  } finally {
    await app.close();
  }

  const review = (id, who = admin) => gold.decide(who, id, { action: 'REVIEW' });
  p = await save('11988888888');
  assert.equal((await review(w.id)).details.value, '+5511999999999');
  await assert.rejects(review(w.id, second));
  await gold.decide(admin, w.id, { action: 'REJECTED', reason: 'Teste local', unpaid: true });
  assert.equal((await wallet()).gold, 40);
  const paid = await request(30);
  await review(paid.id);
  const decision = decisionInput.parse({
    action: 'PAID',
    verified: true,
    receipt: 'E00000000202612291200' + randomBytes(6).toString('hex').slice(0, 11),
  });
  await gold.decide(admin, paid.id, decision);
  await gold.decide(admin, paid.id, decision);
  assert.equal((await wallet()).gold, 10);
  const last = await request(10);
  await review(last.id);
  await assert.rejects(gold.decide(admin, last.id, decision));
  assert.equal((await wallet()).gold, 0);
  console.log(
    'PASS conversion rollback, concurrency, isolation, batch credits, retries, Pix snapshot, claims, rejection, settlement, duplicate receipt',
  );
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
