import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@auto-swe/shared/db', () => ({
  prisma: { connection: { findUnique: vi.fn() } },
}));
vi.mock('@auto-swe/shared/lib/systemConfig', () => ({
  resolveWebUrl: () => 'https://dash.example.com',
}));
const updateMock = vi.fn(async () => undefined);
vi.mock('./slackNotify.js', () => ({
  updateSlackMessage: (...a: unknown[]) => updateMock(...(a as [])),
}));

import { prisma } from '@auto-swe/shared/db';
import { slackAgentRunFinalText, updateSlackAgentRunStatus } from './slackAgentRunStatus.js';

const snapshot = (output: Record<string, unknown>) => ({ nodes: { run: { output } } });

describe('slackAgentRunFinalText', () => {
  it('links the draft pull request and the request page', () => {
    const text = slackAgentRunFinalText({
      agent: 'implementer',
      contextSnapshot: snapshot({ prNumber: 12, prUrl: 'https://github.com/acme/api/pull/12' }),
      repoLabel: 'acme/api',
      requestUrl: 'https://dash.example.com/requests?request=wr-1',
      status: 'SUCCESS',
    });
    expect(text).toContain(':white_check_mark: Agent run `implementer` on *acme/api* finished.');
    expect(text).toContain('<https://github.com/acme/api/pull/12|#12>');
    expect(text).toContain('<https://dash.example.com/requests?request=wr-1|Open in auto-swe>');
  });

  it('names the branch when there is no pull request, escaped', () => {
    const text = slackAgentRunFinalText({
      agent: null,
      contextSnapshot: snapshot({ branch: 'auto/agent-<!channel>' }),
      repoLabel: null,
      requestUrl: null,
      status: 'FAILED',
    });
    expect(text).toContain('finished with status *FAILED*');
    expect(text).toContain('auto/agent-&lt;!channel&gt;');
  });

  it('does not make a link of a URL that could break out of it', () => {
    const text = slackAgentRunFinalText({
      agent: 'implementer',
      contextSnapshot: snapshot({ prUrl: 'https://x.example/|<!here>' }),
      repoLabel: 'acme/api',
      requestUrl: null,
      status: 'SUCCESS',
    });
    expect(text).not.toContain('<!here>');
  });
});

describe('updateSlackAgentRunStatus', () => {
  beforeEach(() => {
    updateMock.mockClear();
    vi.mocked(prisma.connection.findUnique).mockResolvedValue({
      organizationName: 'acme',
      repoName: 'api',
    } as never);
  });

  const workRequest = {
    connectionId: 'conn-1',
    payload: { agentRef: 'implementer', deliver: 'draft_pr' },
    slackChannelId: 'C1',
    slackStatusTs: '1700.1',
  };

  it('edits the status message the gateway recorded', async () => {
    await updateSlackAgentRunStatus({
      contextSnapshot: snapshot({}),
      report: true,
      status: 'SUCCESS',
      workRequest,
      workRequestId: 'wr-1',
    });
    expect(updateMock).toHaveBeenCalledWith(
      'C1',
      '1700.1',
      expect.stringContaining('`implementer` on *acme/api* finished')
    );
  });

  it('does nothing without a status message, or for a run the reaper ended', async () => {
    await updateSlackAgentRunStatus({
      contextSnapshot: null,
      report: true,
      status: 'SUCCESS',
      workRequest: { ...workRequest, slackStatusTs: null },
      workRequestId: 'wr-1',
    });
    await updateSlackAgentRunStatus({
      contextSnapshot: null,
      report: false,
      status: 'FAILED',
      workRequest,
      workRequestId: 'wr-1',
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('never throws when Slack refuses the edit', async () => {
    updateMock.mockRejectedValueOnce(new Error('chat.update failed'));
    await expect(
      updateSlackAgentRunStatus({
        contextSnapshot: null,
        report: true,
        status: 'SUCCESS',
        workRequest,
        workRequestId: 'wr-1',
      })
    ).resolves.toBeUndefined();
  });
});
