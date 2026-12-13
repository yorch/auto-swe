import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcrypt';
import { PrismaClient } from '../generated/prisma/client.js';
import { SEED_PLACEHOLDER_REPO } from '../lib/seedPlaceholder.js';
import { syncBuiltins } from '../lib/syncBuiltins.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL environment variable is required');
}
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
});

async function main() {
  // SEED_ADMIN_PASSWORD is required rather than generated: `yarn db:seed:auth`
  // (provisionAuthAdmin.ts) hashes the same value into better-auth's credential
  // account in a separate process, so a password generated here could never
  // match the one it would see. It is never printed, so log ingestion cannot
  // expose it.
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error(
      'SEED_ADMIN_PASSWORD is required — set it in .env (generate with `openssl rand -base64 24`).'
    );
  }

  // Seed admin user. emailVerified is set TRUE so better-auth's
  // account-linking-by-verified-email picks this row up when the same email
  // later signs in via GitHub / Google / magic-link (otherwise a duplicate
  // would be created).
  // SEED_ADMIN_EMAIL must match the default in provisionAuthAdmin.ts, which
  // looks this row up by the same env var.
  const adminEmail = process.env.SEED_ADMIN_EMAIL ?? 'admin@auto-swe.local';
  const admin = await prisma.user.upsert({
    create: {
      email: adminEmail,
      emailVerified: true,
      passwordHash: await bcrypt.hash(adminPassword, 12),
      role: 'ADMIN',
    },
    update: { emailVerified: true },
    where: { email: adminEmail },
  });
  console.log(`Seed: admin user ready (${admin.id})`);
  console.log(
    '  Sign in with a magic link or GitHub / Google, or with the email+password tab on /login.'
  );
  console.log(
    '  The password tab needs a better-auth credential, which `yarn db:seed` provisions after this step (`yarn db:seed:auth`).'
  );

  // Seed default organization (P5 multi-org foundation). Every team nests
  // under exactly one org; this default keeps single-tenant deployments working
  // unchanged. The ORGANIZATION cascade tier sits between TEAM and GLOBAL.
  const org = await prisma.organization.upsert({
    create: { name: 'Default Organization', slug: 'default' },
    update: {},
    where: { slug: 'default' },
  });
  console.log(`Seed: default organization created (${org.id})`);

  // Seed default team
  const team = await prisma.team.upsert({
    create: {
      description: 'Default team for local development',
      name: 'Default Team',
      orgId: org.id,
      slug: 'default',
    },
    update: { orgId: org.id },
    where: { slug: 'default' },
  });
  console.log(`Seed: default team created (${team.id})`);

  // Add admin to default team as ADMIN
  await prisma.teamMembership.upsert({
    create: {
      role: 'ADMIN',
      teamId: team.id,
      userId: admin.id,
    },
    update: {},
    where: { userId_teamId: { teamId: team.id, userId: admin.id } },
  });
  console.log(`Seed: admin added to default team`);

  // Add admin to default org as organization ADMIN (P5 RBAC)
  await prisma.organizationMembership.upsert({
    create: { orgId: org.id, role: 'ADMIN', userId: admin.id },
    update: {},
    where: { userId_orgId: { orgId: org.id, userId: admin.id } },
  });
  console.log(`Seed: admin added to default org as ADMIN`);

  // Seed a sample git_repo connection for local development. The org/repo
  // uniqueness is a partial index (git_repo only), so use findFirst + create
  // rather than a compound-unique upsert.
  const existingRepo = await prisma.connection.findFirst({
    where: { ...SEED_PLACEHOLDER_REPO, type: 'git_repo' },
  });
  const repo =
    existingRepo ??
    (await prisma.connection.create({
      data: {
        defaultBranch: 'main',
        ...SEED_PLACEHOLDER_REPO,
        teamId: team.id,
        type: 'git_repo',
      },
    }));
  console.log(
    `Seed: placeholder repository ready (${repo.id}): it is ${SEED_PLACEHOLDER_REPO.organizationName}/${SEED_PLACEHOLDER_REPO.repoName}, not a repository to clone`
  );

  // Sync built-in reference data (templates, skills, scanner patterns, tool config).
  // This mirrors what the gateway does at startup so local dev seeding stays consistent.
  await syncBuiltins(prisma);
  console.log(
    'Seed: built-in reference data synced (templates, skills, scanner patterns, tool config)'
  );
  console.log('');
  console.log(
    '  To submit a work request, connect a real repository first and use its ID in place'
  );
  console.log(
    '  of the placeholder below; the placeholder cannot clone, so a run on it is refused.'
  );
  console.log('  Create a token under Settings → API tokens and export it as TOKEN:');
  console.log(`    curl -X POST http://localhost:8080/api/v1/work-requests \\`);
  console.log(`      -H "Authorization: Bearer $TOKEN" \\`);
  console.log(`      -H 'Content-Type: application/json' \\`);
  console.log(
    `      -d '{"externalTicketId":"JIRA-1","description":"Add health endpoint","repoIds":["${repo.id}"]}'`
  );
}

main()
  .catch((err) => {
    // A failed seed must fail the step that ran it, not exit 0 with a log line.
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
