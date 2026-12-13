import { describe, expect, it } from 'vitest';
import {
  capabilityGranters,
  capabilityHolders,
  capabilityHoldersPhrase,
  joinOr,
} from './capabilityHolders';

describe('capabilityHolders', () => {
  it('names the team rank, the organization rank and platform admins a team capability allows', () => {
    expect(capabilityHolders('team.settings.manage', 'Payments')).toEqual([
      'a lead or admin of Payments',
      'an admin of its organization',
      'a platform admin',
    ]);
  });

  it('leaves out an organization role the capability class does not let through', () => {
    expect(capabilityHolders('team.attention.read', 'Payments')).toEqual([
      'a lead or admin of Payments',
      'a platform admin',
    ]);
  });

  it('names only platform admins for a platform capability', () => {
    expect(capabilityHoldersPhrase('platform.users.manage')).toBe('a platform admin');
  });

  it('names the organization itself for an organization capability', () => {
    expect(capabilityHolders('org.baselines.read')).toEqual([
      'a member of the organization',
      'a platform admin',
    ]);
  });

  it('says "the team" when no team is named', () => {
    expect(capabilityHoldersPhrase('team.repos.create')).toBe(
      'a lead or admin of the team, an admin of its organization or a platform admin'
    );
  });
});

describe('capabilityGranters', () => {
  it('names who can give the role that confers a team capability', () => {
    expect(capabilityGranters('team.repos.create', 'Payments')).toEqual([
      'a lead or admin of Payments',
      'an admin of its organization',
      'a platform admin',
    ]);
  });

  it('names only platform admins for a platform capability', () => {
    expect(capabilityGranters('platform.integrations.manage')).toEqual(['a platform admin']);
  });
});

describe('joinOr', () => {
  it('joins with commas and a final "or"', () => {
    expect(joinOr([])).toBe('');
    expect(joinOr(['a'])).toBe('a');
    expect(joinOr(['a', 'b'])).toBe('a or b');
    expect(joinOr(['a', 'b', 'c'])).toBe('a, b or c');
  });
});
