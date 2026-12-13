import { describe, expect, it } from 'vitest';
import { accessRequirement, deniedMessage, deniedReasonHref } from './accessDenied';

describe('access denied notice', () => {
  it('explains which page needs the platform admin role', () => {
    expect(deniedMessage('/admin/users', 'platform-admin')).toBe(
      'You need the platform admin role to open Users. Team and organization admin roles do not include this page. Ask a platform admin if you think you should have access.'
    );
  });

  it('never echoes the attacker-controllable `need` value', () => {
    expect(deniedMessage('/admin/users', '<script>')).toBe(
      'You need more access to open Users. Ask a platform admin if you think you should have access.'
    );
  });

  it('says team and organization admin roles do not open a platform-admin page', () => {
    expect(deniedMessage('/admin/users', 'platform-admin')).toContain(
      'Team and organization admin roles do not include this page.'
    );
    expect(deniedMessage('/admin/users', 'other')).not.toContain('Team and organization admin');
  });

  it('ignores missing or off-site paths', () => {
    expect(deniedMessage(null, 'platform-admin')).toBeNull();
    expect(deniedMessage('//evil.example', 'platform-admin')).toBeNull();
    expect(deniedMessage('https://evil.example', null)).toBeNull();
  });

  it('words the usage and inactive reasons without naming a role', () => {
    expect(deniedMessage('/insights/usage', null, 'usage')).toBe(
      'You need access to usage data to open LLM usage. Ask a platform admin if you think you should have access.'
    );
    expect(deniedMessage('/insights/usage', null, 'inactive')).toMatch(/waiting for approval/);
    expect(deniedReasonHref('/insights/usage', 'inactive')).toBe(
      '/?denied=%2Finsights%2Fusage&reason=inactive'
    );
  });

  it('says nothing when the denied page is Home', () => {
    expect(deniedMessage('/', 'platform-admin')).toBeNull();
  });

  it('falls back to "this page" for a path no page claims', () => {
    expect(deniedMessage('/no/such/page', 'platform-admin')).toContain('to open this page.');
  });
});

describe('accessRequirement', () => {
  it('names the platform admin role and says team or org admin roles do not include it', () => {
    const r = accessRequirement('platform-admin');
    expect(r.needs).toBe('the platform admin role');
    expect(r.note).toContain('Team and organization admin roles');
    expect(r.ask).toContain('Ask a platform admin');
  });

  it('describes a capability by who holds it and what it allows', () => {
    const r = accessRequirement('org.baselines.read');
    expect(r.needs).toBe('to be a member of the organization or a platform admin');
    expect(r.note).toBe("It lets a person: read the organization's human-error baselines.");
    expect(r.ask).toBe(
      'Ask an admin of your organization or a platform admin if you think you should have access.'
    );
  });

  it('says a settings grant is what a settings page needs', () => {
    expect(accessRequirement('settings-writer').needs).toContain('platform setting');
  });
});
