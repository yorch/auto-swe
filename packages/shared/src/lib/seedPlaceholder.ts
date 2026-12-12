/**
 * The sample repository `db:seed` creates so a fresh install has a connection row to point at.
 * It is a placeholder, not a real repository: readiness must not count it as one, and the seed
 * and the gateway agree on its identity through this constant.
 */
export const SEED_PLACEHOLDER_REPO = {
  organizationName: 'your-org',
  repoName: 'your-repo',
} as const;

/**
 * Whether `repo` is the seeded placeholder: a `git_repo` connection carrying exactly the seed's
 * owner and name. There is no `your-org/your-repo` to clone, so a run on it cannot succeed.
 */
export function isSeedPlaceholderRepository(repo: {
  organizationName: string | null;
  repoName: string | null;
  type: string;
}): boolean {
  return (
    repo.type === 'git_repo' &&
    repo.organizationName === SEED_PLACEHOLDER_REPO.organizationName &&
    repo.repoName === SEED_PLACEHOLDER_REPO.repoName
  );
}
