import { describe, expect, it } from 'vitest';
import { describeLaunchError } from '@/lib/agentRun';
import { ApiError } from '@/lib/api';
import { parsePreflightResult, preflightRefusal } from '@/lib/launchPreflight';

const issue = { action: 'Ask a platform admin.', code: 'NO_GIT_CREDENTIAL', message: 'No token.' };

describe('parsePreflightResult', () => {
  it('keeps well-formed issues and drops the rest', () => {
    expect(
      parsePreflightResult({ blocking: [issue, { code: 1 }, null], warnings: 'nope' })
    ).toEqual({ blocking: [issue], warnings: [] });
  });

  it('keeps an href only as an in-app path', () => {
    const parse = (href: string) => parsePreflightResult({ blocking: [{ ...issue, href }] });
    expect(parse('/admin/integrations').blocking[0].href).toBe('/admin/integrations');
    expect(parse('https://evil.example').blocking[0]).not.toHaveProperty('href');
    expect(parse('//evil.example').blocking[0]).not.toHaveProperty('href');
    expect(parse('javascript:alert(1)').blocking[0]).not.toHaveProperty('href');
  });
});

describe('preflightRefusal', () => {
  it('reads the issues of a 422 PREFLIGHT_FAILED', () => {
    const err = new ApiError('This run cannot succeed', 422, 'PREFLIGHT_FAILED', {
      issues: [issue],
      warnings: [],
    });
    expect(preflightRefusal(err)).toEqual({ blocking: [issue], warnings: [] });
  });

  it("falls back to the gateway's message when no issue parses", () => {
    const err = new ApiError('This run cannot succeed', 422, 'PREFLIGHT_FAILED', {});
    expect(preflightRefusal(err)?.blocking[0].message).toBe('This run cannot succeed');
  });

  it('is null for any other failure', () => {
    expect(preflightRefusal(new ApiError('x', 422, 'OTHER'))).toBeNull();
    expect(preflightRefusal(new Error('x'))).toBeNull();
  });
});

describe('describeLaunchError for a preflight refusal', () => {
  it('shows the issues and what to do about them', () => {
    const view = describeLaunchError(
      new ApiError('This run cannot succeed', 422, 'PREFLIGHT_FAILED', { issues: [issue] })
    );
    expect(view).toMatchObject({
      hint: 'Ask a platform admin.',
      message: 'No token.',
      retryable: false,
      title: "This run can't start",
    });
  });
});
