import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { sqlState } from '../../src/infrastructure/persistence/prisma-booking.store';
import { PrismaService } from '../../src/infrastructure/persistence/prisma.service';
import { laneContext } from './support';

const database = laneContext().databases.booking!;
const runtime = new PrismaService(database.appUrl);
const migration = new PrismaService(database.migrateUrl);
after(async () => {
  await Promise.all([runtime.client.$disconnect(), migration.client.$disconnect()]);
});

interface FunctionGrant {
  role: string;
  allowed: boolean;
}

function assertOwnerOnly(grants: FunctionGrant[]) {
  assert.ok(grants.some((grant) => grant.role === 'cw_booking_migrate'));
  assert.ok(grants.some((grant) => grant.role === 'cw_booking_app'));
  assert.ok(
    grants.some((grant) => !['cw_booking_migrate', 'cw_booking_app'].includes(grant.role)),
    'the real lane must include foreign service identities',
  );
  for (const grant of grants)
    assert.equal(grant.allowed, grant.role === 'cw_booking_migrate', grant.role);
}

test('the abandonment trigger keeps invoker rights and denies direct execution outside its migration owner', async () => {
  const rows = await runtime.client.$queryRaw<
    {
      runtimeRole: string;
      owner: string;
      securityDefiner: boolean;
      publicExecute: boolean;
    }[]
  >`SELECT current_user::text AS "runtimeRole", pg_get_userbyid(p.proowner)::text AS owner,
           p.prosecdef AS "securityDefiner",
           EXISTS (
             SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
              WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
           ) AS "publicExecute"
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'app' AND p.proname = 'guard_abandoned_booking_request' AND p.pronargs = 0`;
  assert.deepEqual(rows, [
    {
      runtimeRole: 'cw_booking_app',
      owner: 'cw_booking_migrate',
      securityDefiner: false,
      publicExecute: false,
    },
  ]);
  const grants = await runtime.client.$queryRaw<FunctionGrant[]>`
    SELECT r.rolname::text AS role, has_function_privilege(r.oid, p.oid, 'EXECUTE') AS allowed
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN pg_roles r
     WHERE n.nspname = 'app' AND p.proname = 'guard_abandoned_booking_request'
       AND r.rolname ~ '^cw_[a-z0-9_]+_(app|migrate)$'
     ORDER BY r.rolname`;
  assertOwnerOnly(grants);
  await assert.rejects(
    runtime.client.$queryRaw`SELECT app.guard_abandoned_booking_request()`,
    (error: unknown) => sqlState(error) === '42501',
    'runtime direct calls must fail for insufficient_privilege',
  );
});

test('future Booking functions default to owner-only execution, including foreign runtime and migration roles', async () => {
  const name = `booking_acl_probe_${randomUUID().replaceAll('-', '')}`;
  const rollback = new Error('ROLLBACK_BOOKING_ACL_PROBE');
  await assert.rejects(
    migration.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `CREATE FUNCTION app.${name}() RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      );
      assert.deepEqual(await tx.$queryRawUnsafe(`SELECT app.${name}() AS value`), [{ value: 1 }]);
      const grants = await tx.$queryRaw<FunctionGrant[]>`
        SELECT r.rolname::text AS role, has_function_privilege(r.oid, p.oid, 'EXECUTE') AS allowed
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN pg_roles r
         WHERE n.nspname = 'app' AND p.proname = ${name}
           AND r.rolname ~ '^cw_[a-z0-9_]+_(app|migrate)$'
         ORDER BY r.rolname`;
      assertOwnerOnly(grants);
      const publicGrant = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT has_function_privilege('public', p.oid, 'EXECUTE') AS allowed
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'app' AND p.proname = ${name}`;
      assert.deepEqual(publicGrant, [{ allowed: false }]);
      throw rollback;
    }),
    (error: unknown) => error === rollback,
  );
  assert.deepEqual(
    await runtime.client.$queryRaw<{ exists: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.proname = ${name}) AS exists`,
    [{ exists: false }],
    'the privilege probe must leave no function behind',
  );
});
