import { prisma } from '@auto-swe/shared/db';
import { type FamilyCatalog, modelFamily } from '@auto-swe/shared/lib/modelFamily';
import { parseProviderModelSpec } from '@auto-swe/shared/lib/modelSpec';
import { logWarn } from './activityLog.js';

/**
 * Whether the worker's and the adversary's models are of one family: the catalog row's `family`
 * when set, else the name heuristic (`modelFamily`). Advisory and best-effort — a catalog read
 * that fails falls back to the heuristic alone, and the answer never stops a run.
 */
export async function adversarySameFamily(
  workerSpec: string,
  adversarySpec: string
): Promise<boolean> {
  let catalog: FamilyCatalog | undefined;
  try {
    const where: Array<{ provider: string; modelId: string }> = [];
    for (const spec of [workerSpec, adversarySpec]) {
      try {
        where.push(parseProviderModelSpec(spec));
      } catch {
        // no row for an unparseable spec
      }
    }
    if (where.length > 0) {
      const rows = await prisma.modelCatalogEntry.findMany({
        select: { family: true, modelId: true, provider: true },
        where: { OR: where },
      });
      catalog = new Map(rows.map((r) => [`${r.provider}/${r.modelId}`, { family: r.family }]));
    }
  } catch (error) {
    logWarn('could not read the model catalog for the family check', { error });
  }
  const worker = modelFamily(workerSpec, catalog);
  return worker !== null && worker === modelFamily(adversarySpec, catalog);
}
