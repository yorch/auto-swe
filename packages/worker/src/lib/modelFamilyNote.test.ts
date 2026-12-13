import { describe, expect, it, vi } from 'vitest';

const findMany = vi.hoisted(() => vi.fn());
vi.mock('@auto-swe/shared/db', () => ({ prisma: { modelCatalogEntry: { findMany } } }));
vi.mock('./activityLog.js', () => ({ logWarn: vi.fn() }));

import { adversarySameFamily } from './modelFamilyNote.js';

describe('adversarySameFamily', () => {
  it('reads the catalog family', async () => {
    findMany.mockResolvedValueOnce([{ family: 'house', modelId: 'a', provider: 'acme' }]);
    expect(await adversarySameFamily('acme/a', 'house/b')).toBe(true);
  });

  it('is false across families', async () => {
    findMany.mockResolvedValueOnce([]);
    expect(await adversarySameFamily('anthropic/claude-x', 'openai/gpt-6')).toBe(false);
  });

  it('falls back to the name when the catalog cannot be read', async () => {
    findMany.mockRejectedValueOnce(new Error('db down'));
    expect(await adversarySameFamily('anthropic/claude-x', 'anthropic/claude-y')).toBe(true);
  });
});
