import crypto from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../db.js';

/**
 * `RunInput.title` against real Postgres. The `run_inputs_title` trigger derives it on every insert
 * and update: the launch label when the payload carries one, else `generated_title`. A fake Prisma
 * client cannot run a trigger, so only a database shows that a label beats a generated title in
 * either order of writes, and that a generated title written after the launch reaches `title`
 * without the application setting it.
 *
 * Opt in with `RUN_INPUT_TITLE_PG_TEST=1` and a `DATABASE_URL` that `prisma migrate deploy` has been
 * run against (it writes and deletes rows, so use a throwaway one):
 *
 *   docker run -d --rm --name rit-pg -e POSTGRES_PASSWORD=t -e POSTGRES_DB=t \
 *     -p 127.0.0.1:55498:5432 pgvector/pgvector:pg18
 *   DATABASE_URL=postgresql://postgres:t@127.0.0.1:55498/t yarn workspace @auto-swe/shared db:deploy
 *   RUN_INPUT_TITLE_PG_TEST=1 DATABASE_URL=... yarn vitest run \
 *     packages/shared/src/lib/runInputTitle.pg.test.ts
 */
const enabled = process.env.RUN_INPUT_TITLE_PG_TEST === '1';

const suffix = crypto.randomBytes(4).toString('hex');
const created: string[] = [];

async function launch(requestPayload: string, generatedTitle?: string): Promise<string> {
  const row = await prisma.runInput.create({
    data: {
      description: 'a long prompt that would otherwise be the title',
      externalTicketId: `RIT-${suffix}-${created.length}`,
      ...(generatedTitle === undefined ? {} : { generatedTitle }),
      requestPayload,
    },
    select: { id: true },
  });
  created.push(row.id);
  return row.id;
}

async function titleOf(id: string): Promise<string | null> {
  return (await prisma.runInput.findUniqueOrThrow({ select: { title: true }, where: { id } }))
    .title;
}

describe.skipIf(!enabled)('RunInput.title trigger', () => {
  afterAll(async () => {
    await prisma.runInput.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it('is null for a launch with neither a label nor a generated title', async () => {
    expect(await titleOf(await launch('{}'))).toBeNull();
  });

  it('is the label, trimmed', async () => {
    expect(await titleOf(await launch(JSON.stringify({ label: '  My label  ' })))).toBe('My label');
  });

  it('is the generated title when the launch carries no label', async () => {
    const id = await launch('{}');
    await prisma.runInput.update({ data: { generatedTitle: 'Trial the install' }, where: { id } });
    expect(await titleOf(id)).toBe('Trial the install');
  });

  it('is the generated title when it is written with the launch', async () => {
    expect(await titleOf(await launch('{}', 'Written at insert'))).toBe('Written at insert');
  });

  it('falls back to the generated title for a payload that is not a JSON object', async () => {
    expect(await titleOf(await launch('not json', 'Still titled'))).toBe('Still titled');
  });

  it('keeps the label when a generated title is written after it', async () => {
    const id = await launch(JSON.stringify({ label: 'My label' }));
    await prisma.runInput.update({ data: { generatedTitle: 'Model title' }, where: { id } });
    expect(await titleOf(id)).toBe('My label');
  });

  it('switches to the label when one appears after a generated title', async () => {
    const id = await launch('{}', 'Model title');
    await prisma.runInput.update({
      data: { requestPayload: JSON.stringify({ label: 'Late label' }) },
      where: { id },
    });
    expect(await titleOf(id)).toBe('Late label');
  });

  it('ignores a blank generated title', async () => {
    const id = await launch('{}');
    await prisma.runInput.update({ data: { generatedTitle: '   ' }, where: { id } });
    expect(await titleOf(id)).toBeNull();
  });

  it('cuts a generated title to 200 characters', async () => {
    const id = await launch('{}', 'x'.repeat(300));
    expect(await titleOf(id)).toHaveLength(200);
  });

  it('replaces a value written straight to title, as before', async () => {
    const id = await launch('{}', 'Model title');
    await prisma.runInput.update({ data: { title: 'forced' }, where: { id } });
    expect(await titleOf(id)).toBe('Model title');
  });

  it("lets the run-title activity's guarded write land once, and only on an untitled run", async () => {
    const untitled = await launch('{}');
    const guarded = (id: string, generatedTitle: string) =>
      prisma.runInput.updateMany({
        data: { generatedTitle },
        where: { generatedTitle: null, id, title: null },
      });
    expect((await guarded(untitled, 'First')).count).toBe(1);
    expect((await guarded(untitled, 'Second')).count).toBe(0);
    expect(await titleOf(untitled)).toBe('First');

    const labelled = await launch(JSON.stringify({ label: 'My label' }));
    expect((await guarded(labelled, 'Model title')).count).toBe(0);
    expect(await titleOf(labelled)).toBe('My label');
  });
});
