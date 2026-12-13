/**
 * What the in-app assistant may do on each gateway route, decided once per route.
 *
 * The assistant calls the same routes the dashboard does, as the user it acts for, so a route's own
 * role gate, visibility filter and audit apply to it unchanged. This table decides the one thing
 * those checks cannot: whether a call made by the assistant, rather than by the person, is allowed
 * at all, and whether it needs the person's confirmation first (`docs/history/in-app-assistant.md`).
 *
 * - `read` — the assistant may call it freely. Every GET that is not refused below.
 * - `{ read: reason }` — a non-GET route that stores nothing, so it is treated as a read. The reason
 *   is required, because "this POST writes nothing" is a claim a reviewer has to check.
 * - `confirm` — the assistant may call it only with a grant the user confirmed for that exact
 *   method, URL and body (`assistantGrants.ts`).
 * - `{ never: reason }` — refused to the assistant whatever the user may do.
 *
 * Default-closed: a route with no entry, every DELETE, and every deprecated alias
 * (`/api/v1/admin/*`, `/api/v1/inbox/*`) is refused. `assistantPolicy.test.ts` walks the registered
 * routes and fails on a route with no entry, so adding a route means deciding this.
 */

export type NeverReason =
  /**
   * Approves content that becomes agent instructions or runs commands in a run container (a
   * harness profile). Who may bring that in is an administrator's decision, not a tool call's.
   */
  | 'trustDecision'
  /** A person answers it: a workflow's human step, or the user's own confirmation of an action. */
  | 'humanDecision'
  /** Reads, creates or rotates a credential, token or signing secret. */
  | 'secret'
  /** Manages users, roles, memberships, permission grants or sessions. */
  | 'identity'
  /** Erases data, though not with DELETE. */
  | 'destructive'
  /** Runs compute outside the request — starts a container or a workflow. */
  | 'runsWorkload'
  /**
   * A bulk file download: up to tens of thousands of rows streamed as an attachment, which a tool
   * call cannot consume and which would put the whole file into the conversation.
   */
  | 'bulkExport'
  /** A long-lived event stream, which a tool call cannot consume. */
  | 'stream'
  /** Starts a browser OAuth redirect, which only a person in a browser can complete. */
  | 'oauthFlow'
  /**
   * The assistant panel's own conversations, and the admin view of why other users' replies failed.
   * The assistant reads its conversation through its turn; one that could post here would start
   * turns of its own, and one that read another user's failures would carry their error text into
   * this conversation.
   */
  | 'assistantPanel'
  /**
   * The record of what people were refused and which pages they opened. The assistant acts for one
   * person; it does not read other people's behaviour, and a page view it posted would be its own.
   */
  | 'userActivity'
  /**
   * Reads text a third party wrote from a system the platform does not control (an issue
   * tracker). It would put untrusted instructions into the conversation.
   */
  | 'untrustedText';

export type RoutePolicyEntry = 'read' | 'confirm' | { read: string } | { never: NeverReason };

/** The effective decision for one request. */
export type AssistantAccess = 'read' | 'confirm' | 'never';

export const ASSISTANT_ROUTE_POLICY: Readonly<Record<string, RoutePolicyEntry>> = {
  // Takes a target out of a campaign: a destructive change to someone else's tracked goal.
  'DELETE /api/v1/campaigns/:id/targets/:targetId': { never: 'destructive' },
  // Removes an ordering the person set: a running campaign then starts the target sooner.
  'DELETE /api/v1/campaigns/:id/targets/:targetId/dependencies/:upstreamId': {
    never: 'destructive',
  },
  'DELETE /api/v1/integrations/github-approver-app': { never: 'secret' },
  'DELETE /api/v1/knowledge-base-links/:id': 'confirm',
  'DELETE /api/v1/knowledge-bases/:id': 'confirm',
  'DELETE /api/v1/platform/harness-profiles/:name/mcp-mappings/:serverName': {
    never: 'trustDecision',
  },
  'DELETE /api/v1/platform/review-presets/:id': 'confirm',
  'DELETE /api/v1/platform/review-presets/:id/attachments': 'confirm',
  'DELETE /api/v1/pull-requests/:id/drafts/:draftId': { never: 'humanDecision' },
  'DELETE /api/v1/report-digests/:id': 'confirm',
  'DELETE /api/v1/repositories/:id/setup/secrets/:name': { never: 'secret' },
  'DELETE /api/v1/teams/:id/members/me': { never: 'identity' },
  'DELETE /api/v1/teams/:teamId/plugins/:name': { never: 'trustDecision' },
  'DELETE /api/v1/teams/:teamId/secrets/:name': { never: 'secret' },
  'GET /api/v1/agent-runs/agents': 'read',
  'GET /api/v1/agent-runs/limits': 'read',
  'GET /api/v1/assistant/actions/:id': 'read',
  'GET /api/v1/assistant/api-catalog': 'read',
  'GET /api/v1/assistant/conversations': { never: 'assistantPanel' },
  'GET /api/v1/assistant/conversations/:id': { never: 'assistantPanel' },
  'GET /api/v1/assistant/conversations/:id/messages/:messageId/stream': { never: 'stream' },
  'GET /api/v1/assistant/status': 'read',
  'GET /api/v1/auth/slack/connect': { never: 'oauthFlow' },
  'GET /api/v1/auth/slack/install': { never: 'oauthFlow' },
  'GET /api/v1/auth/tokens': { never: 'secret' },
  'GET /api/v1/automations': 'read',
  'GET /api/v1/automations/events': 'read',
  'GET /api/v1/automations/events/:id/fires': 'read',
  'GET /api/v1/automations/events/templates': 'read',
  'GET /api/v1/campaigns': 'read',
  'GET /api/v1/campaigns/:id': 'read',
  'GET /api/v1/epics': 'read',
  'GET /api/v1/epics/:workflowId': 'read',
  'GET /api/v1/human-error-baselines': 'read',
  'GET /api/v1/human-steps': 'read',
  'GET /api/v1/human-steps/:id': 'read',
  'GET /api/v1/human-steps/stream': { never: 'stream' },
  'GET /api/v1/integrations/github-app-manifest/callback': { never: 'oauthFlow' },
  'GET /api/v1/integrations/github-approver-app': { never: 'secret' },
  'GET /api/v1/knowledge': 'read',
  'GET /api/v1/knowledge-base-links': 'read',
  'GET /api/v1/knowledge-bases': 'read',
  'GET /api/v1/knowledge-bases/:id': 'read',
  'GET /api/v1/knowledge/:id': 'read',
  'GET /api/v1/knowledge/permissions': 'read',
  'GET /api/v1/knowledge/search': 'read',
  'GET /api/v1/lessons': 'read',
  'GET /api/v1/lessons/recall-experiment': 'read',
  'GET /api/v1/lessons/search': 'read',
  'GET /api/v1/lessons/stats': 'read',
  'GET /api/v1/me/join-requests': 'read',
  'GET /api/v1/me/mcp-grants': { never: 'secret' },
  'GET /api/v1/me/permissions': 'read',
  'GET /api/v1/me/preferences': 'read',
  'GET /api/v1/me/summary': 'read',
  'GET /api/v1/orchestrations': 'read',
  'GET /api/v1/orchestrations/:id': 'read',
  'GET /api/v1/orchestrations/:id/events': { never: 'stream' },
  'GET /api/v1/orchestrations/:id/messages': 'read',
  'GET /api/v1/orchestrations/connections': 'read',
  'GET /api/v1/orchestrations/defaults': 'read',
  'GET /api/v1/organizations/:orgId/github/installations': 'read',
  'GET /api/v1/platform/access-tokens': { never: 'secret' },
  'GET /api/v1/platform/activity': { never: 'userActivity' },
  'GET /api/v1/platform/activity/summary': { never: 'userActivity' },
  'GET /api/v1/platform/agent-library': 'read',
  'GET /api/v1/platform/agent-library/:id': 'read',
  'GET /api/v1/platform/agent-library/:id/version-stats': 'read',
  'GET /api/v1/platform/agent-library/:id/versions': 'read',
  'GET /api/v1/platform/analytics/alerts': { never: 'userActivity' },
  'GET /api/v1/platform/analytics/overview': { never: 'userActivity' },
  'GET /api/v1/platform/analytics/users': { never: 'userActivity' },
  'GET /api/v1/platform/analytics/users/:id': { never: 'userActivity' },
  'GET /api/v1/platform/analytics/users/export': { never: 'userActivity' },
  'GET /api/v1/platform/assistant/failures': { never: 'assistantPanel' },
  'GET /api/v1/platform/assistant/failures/:messageId': { never: 'assistantPanel' },
  'GET /api/v1/platform/audit-log': 'read',
  'GET /api/v1/platform/audit-log/export': 'read',
  'GET /api/v1/platform/autonomy-decisions': 'read',
  'GET /api/v1/platform/autonomy-policies': 'read',
  'GET /api/v1/platform/autonomy-policies/:id': 'read',
  'GET /api/v1/platform/bundles': 'read',
  'GET /api/v1/platform/bundles/limits': 'read',
  'GET /api/v1/platform/config/audit-log': 'read',
  'GET /api/v1/platform/config/canary': 'read',
  'GET /api/v1/platform/config/consolidation': 'read',
  'GET /api/v1/platform/config/eval-schedule': 'read',
  'GET /api/v1/platform/config/figma': { never: 'secret' },
  'GET /api/v1/platform/config/github': { never: 'secret' },
  'GET /api/v1/platform/config/grants': 'read',
  'GET /api/v1/platform/config/grants/preview': 'read',
  'GET /api/v1/platform/config/issue-tracker': { never: 'secret' },
  'GET /api/v1/platform/config/knowledge-base': { never: 'secret' },
  'GET /api/v1/platform/config/revalidation': 'read',
  'GET /api/v1/platform/config/settings': 'read',
  'GET /api/v1/platform/config/slack': { never: 'secret' },
  'GET /api/v1/platform/config/test-decrypt': { never: 'secret' },
  'GET /api/v1/platform/config/workflow-defaults': 'read',
  'GET /api/v1/platform/credentials': { never: 'secret' },
  'GET /api/v1/platform/embedding-config': { never: 'secret' },
  'GET /api/v1/platform/embedding-config/reembed': 'read',
  'GET /api/v1/platform/evals': 'read',
  'GET /api/v1/platform/evals/:id': 'read',
  'GET /api/v1/platform/evals/:id/lessons': 'read',
  'GET /api/v1/platform/evals/results': 'read',
  'GET /api/v1/platform/evals/rubrics': 'read',
  'GET /api/v1/platform/evals/runs': 'read',
  'GET /api/v1/platform/evals/runs/:id': 'read',
  'GET /api/v1/platform/evals/suite-health': 'read',
  'GET /api/v1/platform/evals/trends': 'read',
  'GET /api/v1/platform/github-host-credentials': { never: 'secret' },
  'GET /api/v1/platform/github-installations': 'read',
  'GET /api/v1/platform/github-installations/:id/link-impact': 'read',
  'GET /api/v1/platform/github-webhook-secrets': { never: 'secret' },
  'GET /api/v1/platform/harness-profiles': 'read',
  'GET /api/v1/platform/harness-profiles/:name': 'read',
  'GET /api/v1/platform/harness-profiles/:name/enablements': 'read',
  'GET /api/v1/platform/join-request-notifications': { never: 'identity' },
  'GET /api/v1/platform/marketplaces': 'read',
  'GET /api/v1/platform/marketplaces/:id': 'read',
  'GET /api/v1/platform/mcp-connections': 'read',
  'GET /api/v1/platform/model-catalog': 'read',
  'GET /api/v1/platform/model-catalog/role-pricing': 'read',
  'GET /api/v1/platform/model-catalog/suggestions': 'read',
  'GET /api/v1/platform/model-catalog/unpriced': 'read',
  'GET /api/v1/platform/organizations': 'read',
  'GET /api/v1/platform/organizations/:orgId': 'read',
  'GET /api/v1/platform/organizations/:orgId/budget': 'read',
  'GET /api/v1/platform/organizations/:orgId/budget/status': 'read',
  // The organization queue names the people asking to join: a reviewer's to read, not a tool call's.
  'GET /api/v1/platform/organizations/:orgId/join-requests': { never: 'identity' },
  'GET /api/v1/platform/organizations/:orgId/members': 'read',
  'GET /api/v1/platform/organizations/budget-alerts': 'read',
  'GET /api/v1/platform/readiness': 'read',
  'GET /api/v1/platform/review-presets': 'read',
  'GET /api/v1/platform/review-presets/:id': 'read',
  'GET /api/v1/platform/scanner-patterns': 'read',
  'GET /api/v1/platform/security-events': 'read',
  'GET /api/v1/platform/security-events/summary': 'read',
  'GET /api/v1/platform/sessions': { never: 'identity' },
  'GET /api/v1/platform/skill-sources': 'read',
  'GET /api/v1/platform/skill-sources/:id': 'read',
  'GET /api/v1/platform/skill-sources/:id/diff': 'read',
  'GET /api/v1/platform/skills': 'read',
  'GET /api/v1/platform/skills/:id': 'read',
  'GET /api/v1/platform/skills/:id/revisions': 'read',
  'GET /api/v1/platform/skills/effectiveness': 'read',
  'GET /api/v1/platform/slack-channels': 'read',
  'GET /api/v1/platform/slack-channels/:id': 'read',
  'GET /api/v1/platform/slack-channels/:id/audit': 'read',
  'GET /api/v1/platform/slack-channels/:id/budget': 'read',
  'GET /api/v1/platform/slack-channels/:id/memory': 'read',
  'GET /api/v1/platform/slack-channels/:id/open-items': 'read',
  'GET /api/v1/platform/slack-channels/workspaces': 'read',
  'GET /api/v1/platform/tool-catalog': 'read',
  'GET /api/v1/platform/transcripts/access-log': { never: 'secret' },
  'GET /api/v1/platform/transcripts/export': { never: 'secret' },
  'GET /api/v1/platform/usage': 'read',
  'GET /api/v1/platform/usage/export': { never: 'bulkExport' },
  'GET /api/v1/platform/usage/scopes': 'read',
  'GET /api/v1/pr-evaluations': 'read',
  'GET /api/v1/pr-evaluations/:id': 'read',
  'GET /api/v1/pr-evaluations/engagement': 'read',
  'GET /api/v1/pull-requests': 'read',
  'GET /api/v1/pull-requests/:id/cockpit': 'read',
  'GET /api/v1/pull-requests/outcomes': 'read',
  'GET /api/v1/pull-requests/outcomes/export': { never: 'bulkExport' },
  'GET /api/v1/pull-requests/review-time': 'read',
  'GET /api/v1/report-digests': 'read',
  'GET /api/v1/report-digests/unsubscribe': { never: 'secret' },
  'GET /api/v1/reports/automations': 'read',
  'GET /api/v1/reports/budget': 'read',
  'GET /api/v1/reports/delivery': 'read',
  'GET /api/v1/reports/hitl': 'read',
  'GET /api/v1/reports/outcomes': 'read',
  'GET /api/v1/reports/outcomes/latest': 'read',
  'GET /api/v1/reports/quality': 'read',
  'GET /api/v1/repositories': 'read',
  'GET /api/v1/repositories/:id': 'read',
  'GET /api/v1/repositories/:id/dependencies': 'read',
  'GET /api/v1/repositories/:id/knowledge-bases/effective': 'read',
  'GET /api/v1/repositories/:id/onboarding-pr/:workflowId': 'read',
  'GET /api/v1/repositories/:id/pr-evaluation': 'read',
  'GET /api/v1/repositories/:id/review-routing': 'read',
  'GET /api/v1/repositories/:id/setup-blockers': 'read',
  'GET /api/v1/repositories/:id/setup/eval-datasets': 'read',
  'GET /api/v1/repositories/:id/setup/pull-request/:requestId': 'read',
  'GET /api/v1/repositories/:id/setup/secrets': { never: 'secret' },
  'GET /api/v1/repositories/:id/share-candidates': 'read',
  'GET /api/v1/repositories/credentials/mine': { never: 'secret' },
  'GET /api/v1/repositories/dependencies/unresolved': 'read',
  'GET /api/v1/repositories/github/available': 'read',
  'GET /api/v1/review-presets': 'read',
  'GET /api/v1/run-plans': 'read',
  'GET /api/v1/run-plans/:id': 'read',
  // A poll of a finished job stores it as a PENDING plan (and an audit row) for its own requester,
  // once. The write is the requester's own job, already authorized by the `POST /run-plans` they
  // confirmed, and it launches nothing; so it stays a read.
  'GET /api/v1/run-plans/jobs/:jobId': 'read',
  'GET /api/v1/scheduled-work-requests': 'read',
  'GET /api/v1/teams': 'read',
  'GET /api/v1/teams/:id': 'read',
  'GET /api/v1/teams/:id/accessible-credentials': { never: 'secret' },
  'GET /api/v1/teams/:id/agent-library': 'read',
  'GET /api/v1/teams/:id/agent-library/options': 'read',
  'GET /api/v1/teams/:id/attention/failures': 'read',
  'GET /api/v1/teams/:id/autonomy-decisions': 'read',
  'GET /api/v1/teams/:id/autonomy-policy': 'read',
  'GET /api/v1/teams/:id/budget': 'read',
  'GET /api/v1/teams/:id/budget-requests': 'read',
  'GET /api/v1/teams/:id/budget-requests/mine': 'read',
  'GET /api/v1/teams/:id/budget/status': 'read',
  'GET /api/v1/teams/:id/credentials': { never: 'secret' },
  'GET /api/v1/teams/:id/egress-allowlist': 'read',
  'GET /api/v1/teams/:id/join-requests': { never: 'identity' },
  'GET /api/v1/teams/:id/knowledge-bases/effective': 'read',
  'GET /api/v1/teams/:id/members': 'read',
  'GET /api/v1/teams/:id/overview': 'read',
  'GET /api/v1/teams/:id/security-events': 'read',
  'GET /api/v1/teams/:id/shell-image-allowlist': 'read',
  'GET /api/v1/teams/:teamId/callback-endpoints': 'read',
  'GET /api/v1/teams/:teamId/callback-endpoints/:endpointId/deliveries': 'read',
  'GET /api/v1/teams/:teamId/event-endpoints': 'read',
  'GET /api/v1/teams/:teamId/plugins': 'read',
  'GET /api/v1/teams/:teamId/secrets': { never: 'secret' },
  'GET /api/v1/teams/:teamId/service-principals': { never: 'secret' },
  'GET /api/v1/teams/:teamId/service-principals/:id': { never: 'secret' },
  'GET /api/v1/teams/:teamId/service-principals/:id/tokens': { never: 'secret' },
  'GET /api/v1/teams/:teamId/skills': 'read',
  'GET /api/v1/teams/directory': 'read',
  'GET /api/v1/teams/directory/organizations': 'read',
  'GET /api/v1/tickets': 'read',
  'GET /api/v1/tickets/preview': { never: 'untrustedText' },
  'GET /api/v1/transcripts/:id': { never: 'secret' },
  'GET /api/v1/transcripts/:id/content': { never: 'secret' },
  'GET /api/v1/users': 'read',
  'GET /api/v1/users/lookup': 'read',
  'GET /api/v1/work-requests': 'read',
  'GET /api/v1/workflow-runs': 'read',
  'GET /api/v1/workflow-runs/:id': 'read',
  'GET /api/v1/workflow-runs/:id/activity': 'read',
  'GET /api/v1/workflow-runs/:id/activity/export': { never: 'secret' },
  'GET /api/v1/workflow-runs/:id/artifacts/:artifactId': 'read',
  'GET /api/v1/workflow-runs/:id/autonomy-decisions': 'read',
  'GET /api/v1/workflow-runs/:id/callback-deliveries': 'read',
  'GET /api/v1/workflow-runs/:id/effects': 'read',
  'GET /api/v1/workflow-runs/:id/eval-results': 'read',
  'GET /api/v1/workflow-runs/:id/evidence': 'read',
  'GET /api/v1/workflow-runs/:id/evidence/:evidenceId/content': { never: 'secret' },
  'GET /api/v1/workflow-runs/:id/http-calls/:callId': { never: 'secret' },
  'GET /api/v1/workflow-runs/:id/lessons': 'read',
  'GET /api/v1/workflow-runs/:id/traces': 'read',
  'GET /api/v1/workflow-runs/:id/transcripts': { never: 'secret' },
  'GET /api/v1/workflow-runs/requests': 'read',
  'GET /api/v1/workflow-steps/registry': 'read',
  'GET /api/v1/workflow-templates': 'read',
  'GET /api/v1/workflow-templates/:id': 'read',
  'GET /api/v1/workflow-templates/:id/analytics': 'read',
  'GET /api/v1/workflow-templates/:id/approval-rules': 'read',
  'GET /api/v1/workflow-templates/:id/diff': 'read',
  'GET /api/v1/workflow-templates/:id/preflight': 'read',
  'GET /api/v1/workflow-templates/:id/runs': 'read',
  'GET /api/v1/workflow-templates/:id/versions/:version': 'read',
  'GET /api/v1/workflow-templates/analytics': 'read',
  'GET /api/v1/workflow-templates/analytics/export': { never: 'bulkExport' },
  'GET /api/v1/workflow-templates/generate/jobs/:jobId': 'read',
  'GET /api/v1/workflows': 'read',
  'GET /api/v1/workflows/:id': 'read',
  'PATCH /api/v1/assistant/conversations/:id': { never: 'assistantPanel' },
  'PATCH /api/v1/automations/events/:id': 'confirm',
  // Rewrites the brief a draft pull request is opened from: the launcher's own decision, as confirm.
  'PATCH /api/v1/campaigns/:id/targets/:targetId': { never: 'humanDecision' },
  'PATCH /api/v1/knowledge-base-links/:id': 'confirm',
  'PATCH /api/v1/knowledge-bases/:id': 'confirm',
  'PATCH /api/v1/me/preferences': 'confirm',
  'PATCH /api/v1/platform/autonomy-policies/:id': 'confirm',
  'PATCH /api/v1/platform/evals/:id': 'confirm',
  'PATCH /api/v1/platform/evals/:id/cases/:caseId': 'confirm',
  'PATCH /api/v1/platform/github-host-credentials/:id': { never: 'secret' },
  'PATCH /api/v1/platform/github-installations/:id': 'confirm',
  'PATCH /api/v1/platform/github-webhook-secrets/:id': { never: 'secret' },
  'PATCH /api/v1/platform/harness-profiles/:name': { never: 'trustDecision' },
  'PATCH /api/v1/platform/marketplaces/:id': { never: 'trustDecision' },
  'PATCH /api/v1/platform/mcp-connections/:id': { never: 'secret' },
  'PATCH /api/v1/platform/organizations/:orgId': 'confirm',
  'PATCH /api/v1/platform/organizations/:orgId/budget': 'confirm',
  'PATCH /api/v1/platform/organizations/:orgId/members/:userId': { never: 'identity' },
  'PATCH /api/v1/platform/review-presets/:id': 'confirm',
  'PATCH /api/v1/platform/skill-sources/:id': 'confirm',
  'PATCH /api/v1/platform/slack-channels/:id': 'confirm',
  'PATCH /api/v1/platform/slack-channels/:id/memory/:memoryId': 'confirm',
  'PATCH /api/v1/platform/slack-channels/:id/open-items/:itemId': 'confirm',
  'PATCH /api/v1/pull-requests/:id/drafts/:draftId': { never: 'humanDecision' },
  'PATCH /api/v1/report-digests/:id': 'confirm',
  'PATCH /api/v1/repositories/:id': 'confirm',
  'PATCH /api/v1/repositories/:id/dependencies/:edgeId': 'confirm',
  'PATCH /api/v1/repositories/:id/shares/:teamId': 'confirm',
  'PATCH /api/v1/scheduled-work-requests/:id': 'confirm',
  'PATCH /api/v1/teams/:id': 'confirm',
  'PATCH /api/v1/teams/:id/budget': 'confirm',
  'PATCH /api/v1/teams/:id/members/:userId': { never: 'identity' },
  'PATCH /api/v1/teams/:teamId/callback-endpoints/:endpointId': 'confirm',
  'PATCH /api/v1/teams/:teamId/event-endpoints/:id': 'confirm',
  'PATCH /api/v1/teams/:teamId/service-principals/:id': { never: 'secret' },
  'PATCH /api/v1/users/:id': { never: 'identity' },
  'PATCH /api/v1/workflow-templates/:id': 'confirm',
  'POST /api/auth/device/code': { never: 'oauthFlow' },
  'POST /api/v1/activity/ui': { never: 'userActivity' },
  'POST /api/v1/agent-runs': 'confirm',
  'POST /api/v1/agent-runs/:workRequestId/rerun': 'confirm',
  'POST /api/v1/assistant/actions': {
    read: 'records a proposal the user must confirm; changes nothing else',
  },
  'POST /api/v1/assistant/actions/:id/confirm': { never: 'humanDecision' },
  'POST /api/v1/assistant/actions/:id/decline': { never: 'humanDecision' },
  'POST /api/v1/assistant/conversations': { never: 'assistantPanel' },
  'POST /api/v1/assistant/conversations/:id/close': { never: 'assistantPanel' },
  'POST /api/v1/assistant/conversations/:id/messages': { never: 'assistantPanel' },
  'POST /api/v1/assistant/conversations/:id/title/reset': { never: 'assistantPanel' },
  'POST /api/v1/auth/tokens': { never: 'secret' },
  'POST /api/v1/automations/events': 'confirm',
  'POST /api/v1/automations/events/:id/fires/:fireId/retry': 'confirm',
  // One call opens up to `workflow.campaignMaxTargets` draft pull requests across other teams'
  // repositories, which is more than the epics' `confirm` is meant to cover: a person launches it.
  'POST /api/v1/campaigns': { never: 'runsWorkload' },
  // Only stops work: opened drafts are left alone.
  'POST /api/v1/campaigns/:id/cancel': 'confirm',
  // Confirms the planner's briefs: the launcher's own decision, which authorizes draft pull requests
  // in other teams' repositories.
  'POST /api/v1/campaigns/:id/confirm': { never: 'humanDecision' },
  // Stops and restarts the starting of new attempts; opened drafts and running attempts are untouched.
  'POST /api/v1/campaigns/:id/pause': 'confirm',
  'POST /api/v1/campaigns/:id/resume': 'confirm',
  // Hands the campaign, and so the identity of every child, to another person.
  'POST /api/v1/campaigns/:id/takeover': { never: 'identity' },
  // Adds repositories whose pull requests the platform will open, and retries a target: each
  // authorizes a run in another team's repository.
  'POST /api/v1/campaigns/:id/targets': { never: 'runsWorkload' },
  // The worker's call, authenticated by a campaign token. It starts a run, so never a tool call.
  'POST /api/v1/campaigns/:id/targets/:targetId/attempts': { never: 'runsWorkload' },
  'POST /api/v1/campaigns/:id/targets/:targetId/retry': { never: 'runsWorkload' },
  'POST /api/v1/epics': 'confirm',
  'POST /api/v1/human-error-baselines': 'confirm',
  'POST /api/v1/human-steps/:id/nudge': 'confirm',
  'POST /api/v1/human-steps/:id/respond': { never: 'humanDecision' },
  'POST /api/v1/integrations/github-app-manifest': { never: 'oauthFlow' },
  'POST /api/v1/integrations/github-approver-app/test': { never: 'secret' },
  'POST /api/v1/knowledge': 'confirm',
  'POST /api/v1/knowledge-base-links': 'confirm',
  'POST /api/v1/knowledge-bases': 'confirm',
  'POST /api/v1/knowledge-bases/:id/reindex': { never: 'runsWorkload' },
  'POST /api/v1/knowledge/:id/approve': 'confirm',
  'POST /api/v1/knowledge/:id/publish': 'confirm',
  'POST /api/v1/knowledge/:id/reject': 'confirm',
  'POST /api/v1/knowledge/:id/supersede': 'confirm',
  'POST /api/v1/lessons/:id/flags': 'confirm',
  'POST /api/v1/lessons/:id/quarantine': 'confirm',
  'POST /api/v1/lessons/:id/restore': 'confirm',
  'POST /api/v1/lessons/consolidate': 'confirm',
  'POST /api/v1/me/join-requests/:requestId/withdraw': 'confirm',
  'POST /api/v1/orchestrations': 'confirm',
  'POST /api/v1/orchestrations/:id/approvals/:approvalId': { never: 'humanDecision' },
  'POST /api/v1/orchestrations/:id/attach': { never: 'humanDecision' },
  'POST /api/v1/orchestrations/:id/attach/decline': { never: 'humanDecision' },
  'POST /api/v1/orchestrations/:id/campaign-proposals': { never: 'runsWorkload' },
  'POST /api/v1/orchestrations/:id/cancel': { never: 'destructive' },
  'POST /api/v1/orchestrations/:id/children': { never: 'runsWorkload' },
  'POST /api/v1/orchestrations/:id/children/:childId/cancel': { never: 'destructive' },
  'POST /api/v1/orchestrations/:id/children/:childId/messages': 'confirm',
  'POST /api/v1/orchestrations/:id/end': { never: 'destructive' },
  'POST /api/v1/orchestrations/:id/messages': 'confirm',
  'POST /api/v1/organizations/:orgId/github/connect': { never: 'oauthFlow' },
  'POST /api/v1/organizations/:orgId/github/installations/:id/retire': 'confirm',
  'POST /api/v1/organizations/github/claim': { never: 'oauthFlow' },
  'POST /api/v1/platform/agent-library': 'confirm',
  'POST /api/v1/platform/agent-library/:id/restore': 'confirm',
  'POST /api/v1/platform/agent-library/bulk-model': 'confirm',
  'POST /api/v1/platform/agent-library/bulk-model/preview': {
    read: 'a dry run of the bulk model change; stores nothing',
  },
  'POST /api/v1/platform/autonomy-policies': 'confirm',
  'POST /api/v1/platform/bundles/export': 'confirm',
  'POST /api/v1/platform/bundles/install': 'confirm',
  'POST /api/v1/platform/bundles/install-from-url': 'confirm',
  'POST /api/v1/platform/bundles/preview': 'confirm',
  'POST /api/v1/platform/config/consolidation/trigger': 'confirm',
  'POST /api/v1/platform/config/eval-schedule/trigger': 'confirm',
  'POST /api/v1/platform/config/figma/test': 'confirm',
  'POST /api/v1/platform/config/github/test': 'confirm',
  'POST /api/v1/platform/config/grants': { never: 'identity' },
  'POST /api/v1/platform/config/issue-tracker/detect-fields': 'confirm',
  'POST /api/v1/platform/config/issue-tracker/test': 'confirm',
  'POST /api/v1/platform/config/knowledge-base/test': 'confirm',
  'POST /api/v1/platform/config/revalidation/trigger': 'confirm',
  'POST /api/v1/platform/config/slack/test': 'confirm',
  'POST /api/v1/platform/connections/test': 'confirm',
  'POST /api/v1/platform/credentials': { never: 'secret' },
  'POST /api/v1/platform/credentials/:id/test': { never: 'secret' },
  'POST /api/v1/platform/embedding-config/reembed': 'confirm',
  'POST /api/v1/platform/evals': 'confirm',
  'POST /api/v1/platform/evals/:id/cases/:caseId/rescreen': 'confirm',
  'POST /api/v1/platform/evals/:id/lessons/import': 'confirm',
  'POST /api/v1/platform/evals/:id/rescreen': 'confirm',
  'POST /api/v1/platform/evals/rubrics': 'confirm',
  'POST /api/v1/platform/evals/runs': 'confirm',
  'POST /api/v1/platform/github-host-credentials': { never: 'secret' },
  'POST /api/v1/platform/github-host-credentials/:id/test': { never: 'secret' },
  'POST /api/v1/platform/github-installations': 'confirm',
  'POST /api/v1/platform/github-webhook-secrets': { never: 'secret' },
  'POST /api/v1/platform/harness-profiles': { never: 'trustDecision' },
  'POST /api/v1/platform/harness-profiles/:name/accept': { never: 'trustDecision' },
  'POST /api/v1/platform/harness-profiles/:name/check': { never: 'trustDecision' },
  'POST /api/v1/platform/harness-profiles/:name/preview-update': { never: 'trustDecision' },
  'POST /api/v1/platform/harness-profiles/preview': { never: 'trustDecision' },
  'POST /api/v1/platform/join-request-notifications/:id/retry': { never: 'identity' },
  'POST /api/v1/platform/marketplaces': { never: 'trustDecision' },
  'POST /api/v1/platform/marketplaces/:id/accept-update': { never: 'trustDecision' },
  'POST /api/v1/platform/marketplaces/:id/check': { never: 'trustDecision' },
  'POST /api/v1/platform/marketplaces/:id/entries/approve': { never: 'trustDecision' },
  'POST /api/v1/platform/marketplaces/:id/entries/preview': { never: 'trustDecision' },
  'POST /api/v1/platform/marketplaces/preview': { never: 'trustDecision' },
  'POST /api/v1/platform/mcp-connections': { never: 'secret' },
  'POST /api/v1/platform/mcp-connections/:id/test': 'confirm',
  'POST /api/v1/platform/model-catalog': 'confirm',
  'POST /api/v1/platform/model-catalog/:id/reset': 'confirm',
  'POST /api/v1/platform/model-catalog/batch': 'confirm',
  'POST /api/v1/platform/model-catalog/discover': 'confirm',
  'POST /api/v1/platform/model-catalog/price-hints': 'confirm',
  'POST /api/v1/platform/model-catalog/price-hints/batch': 'confirm',
  'POST /api/v1/platform/model-catalog/suggestions/:id/dismiss': 'confirm',
  'POST /api/v1/platform/model-catalog/suggestions/:id/undismiss': 'confirm',
  // Approving a request creates an organization and a team membership: a person decides it.
  'POST /api/v1/platform/organizations/:orgId/join-requests/:requestId/approve': {
    never: 'identity',
  },
  'POST /api/v1/platform/organizations/:orgId/join-requests/:requestId/reject': {
    never: 'identity',
  },
  'POST /api/v1/platform/organizations/:orgId/members': { never: 'identity' },
  'POST /api/v1/platform/organizations/:orgId/members/invite': { never: 'identity' },
  'POST /api/v1/platform/organizations/:orgId/teams': 'confirm',
  'POST /api/v1/platform/review-presets': 'confirm',
  'POST /api/v1/platform/review-presets/:id/attachments': 'confirm',
  'POST /api/v1/platform/scanner-patterns': 'confirm',
  'POST /api/v1/platform/scanner-patterns/test': {
    read: 'runs a candidate pattern against samples and stores nothing',
  },
  'POST /api/v1/platform/sessions/revoke-user': { never: 'identity' },
  'POST /api/v1/platform/shell-audit/prune': { never: 'destructive' },
  'POST /api/v1/platform/skill-sources': 'confirm',
  'POST /api/v1/platform/skill-sources/:id/accept': 'confirm',
  'POST /api/v1/platform/skill-sources/:id/check': 'confirm',
  'POST /api/v1/platform/skill-sources/:id/install': 'confirm',
  'POST /api/v1/platform/skill-sources/preview': 'confirm',
  'POST /api/v1/platform/skills': 'confirm',
  'POST /api/v1/platform/skills/:id/revisions/:revision/restore': 'confirm',
  'POST /api/v1/platform/skills/:id/verify': 'confirm',
  'POST /api/v1/platform/slack-channels': 'confirm',
  'POST /api/v1/platform/slack-channels/:id/budget/reset': 'confirm',
  'POST /api/v1/platform/slack-channels/memory/erase-user': { never: 'destructive' },
  // A row is a download that runs in agent workspaces. The admin cannot vet a URL and digest from a
  // confirmation dialog, so a prompt-injected assistant must not be able to propose one.
  'POST /api/v1/platform/tool-catalog': { never: 'runsWorkload' },
  'POST /api/v1/platform/tool-catalog/:id/reset': 'confirm',
  'POST /api/v1/platform/tool-catalog/:id/revoke': 'confirm',
  'POST /api/v1/prd-runs': 'confirm',
  'POST /api/v1/pull-requests/:id/drafts': { never: 'humanDecision' },
  'POST /api/v1/pull-requests/:id/review': { never: 'humanDecision' },
  'POST /api/v1/pull-requests/:id/review/check': { never: 'humanDecision' },
  'POST /api/v1/pull-requests/:id/send-back': { never: 'humanDecision' },
  'POST /api/v1/pull-requests/:id/visit': { never: 'humanDecision' },
  'POST /api/v1/report-digests': 'confirm',
  'POST /api/v1/report-digests/:id/send-test': 'confirm',
  'POST /api/v1/report-digests/unsubscribe': { never: 'secret' },
  'POST /api/v1/repositories': 'confirm',
  'POST /api/v1/repositories/:id/dependencies': 'confirm',
  'POST /api/v1/repositories/:id/dependencies/infer': 'confirm',
  // Starts a workspace container on a candidate image — it may not be driven by a tool call.
  'POST /api/v1/repositories/:id/executor-image/probe': { never: 'runsWorkload' },
  'POST /api/v1/repositories/:id/onboarding-checklist/dismiss': 'confirm',
  'POST /api/v1/repositories/:id/onboarding-pr': 'confirm',
  'POST /api/v1/repositories/:id/onboarding-runs': 'confirm',
  'POST /api/v1/repositories/:id/preview/env-to-secrets': { never: 'secret' },
  'POST /api/v1/repositories/:id/setup-blockers/:blockerId/resolve': 'confirm',
  'POST /api/v1/repositories/:id/setup/pull-request': 'confirm',
  'POST /api/v1/repositories/:id/test-access': 'confirm',
  'POST /api/v1/repositories/:id/test-pagerduty': 'confirm',
  // Sends a real (test-marked) change event to the PagerDuty service.
  'POST /api/v1/repositories/:id/test-pagerduty-events': 'confirm',
  'POST /api/v1/repositories/dependencies/scan': 'confirm',
  'POST /api/v1/repositories/import': 'confirm',
  'POST /api/v1/run-plans': 'confirm',
  'POST /api/v1/run-plans/:id/approve': { never: 'humanDecision' },
  'POST /api/v1/run-plans/:id/reject': 'confirm',
  // Creates a DRAFT template in the plan's team; a draft serves no run until another person reviews it.
  'POST /api/v1/run-plans/:id/save-as-template': 'confirm',
  // Not a read: it writes an audit row (the rate-limit count), starts a ranking workflow and spends
  // model tokens charged to the repository's team. The ranking launches nothing.
  'POST /api/v1/run-plans/route': 'confirm',
  'POST /api/v1/scheduled-work-requests': 'confirm',
  'POST /api/v1/scheduled-work-requests/:id/fire': 'confirm',
  'POST /api/v1/teams': 'confirm',
  'POST /api/v1/teams/:id/agent-library': 'confirm',
  'POST /api/v1/teams/:id/budget-requests': 'confirm',
  'POST /api/v1/teams/:id/budget-requests/:requestId/cancel': 'confirm',
  'POST /api/v1/teams/:id/budget-requests/:requestId/dismiss': 'confirm',
  'POST /api/v1/teams/:id/credentials': { never: 'secret' },
  'POST /api/v1/teams/:id/failure-assignments': 'confirm',
  'POST /api/v1/teams/:id/join-requests': 'confirm',
  'POST /api/v1/teams/:id/join-requests/:requestId/approve': { never: 'identity' },
  'POST /api/v1/teams/:id/join-requests/:requestId/reject': { never: 'identity' },
  'POST /api/v1/teams/:id/members': { never: 'identity' },
  'POST /api/v1/teams/:id/members/invite': { never: 'identity' },
  'POST /api/v1/teams/:teamId/callback-endpoints': { never: 'secret' },
  'POST /api/v1/teams/:teamId/callback-endpoints/:endpointId/deliveries/:deliveryId/redeliver':
    'confirm',
  'POST /api/v1/teams/:teamId/callback-endpoints/:endpointId/rotate-secret': { never: 'secret' },
  'POST /api/v1/teams/:teamId/event-endpoints': { never: 'secret' },
  'POST /api/v1/teams/:teamId/event-endpoints/:id/secret/rotate': { never: 'secret' },
  'POST /api/v1/teams/:teamId/service-principals': { never: 'secret' },
  'POST /api/v1/teams/:teamId/service-principals/:id/tokens': { never: 'secret' },
  'POST /api/v1/transcripts/:id/download-link': { never: 'secret' },
  'POST /api/v1/transcripts/:id/verify': { never: 'secret' },
  'POST /api/v1/users': { never: 'identity' },
  'POST /api/v1/users/invite': { never: 'identity' },
  'POST /api/v1/work-requests': 'confirm',
  'POST /api/v1/work-requests/:id/retry': 'confirm',
  'POST /api/v1/workflow-runs/:id/cancel': 'confirm',
  'POST /api/v1/workflow-runs/:id/evidence/:evidenceId/link': { never: 'secret' },
  'POST /api/v1/workflow-runs/:id/reviews': 'confirm',
  'POST /api/v1/workflow-runs/:id/reviews/fix-retry': 'confirm',
  'POST /api/v1/workflow-templates': 'confirm',
  'POST /api/v1/workflow-templates/:id/explain': {
    read: 'describes a template and stores nothing',
  },
  'POST /api/v1/workflow-templates/:id/promote': 'confirm',
  'POST /api/v1/workflow-templates/:id/refine': 'confirm',
  'POST /api/v1/workflow-templates/:id/runs': 'confirm',
  'POST /api/v1/workflow-templates/:id/versions': 'confirm',
  'POST /api/v1/workflow-templates/:id/versions/:version/review': 'confirm',
  'POST /api/v1/workflow-templates/:id/webhook/regenerate': { never: 'secret' },
  'POST /api/v1/workflow-templates/:id/webhook/signing-secret/rotate': { never: 'secret' },
  'POST /api/v1/workflow-templates/generate': 'confirm',
  'POST /api/v1/workflow-templates/generate/jobs': 'confirm',
  'POST /api/v1/workflow-templates/validate': { read: 'checks a spec and stores nothing' },
  'PUT /api/v1/integrations/github-approver-app': { never: 'secret' },
  'PUT /api/v1/knowledge-bases/:id/shares': 'confirm',
  'PUT /api/v1/knowledge/:id': 'confirm',
  'PUT /api/v1/platform/agent-library/:id': 'confirm',
  'PUT /api/v1/platform/config/canary': 'confirm',
  'PUT /api/v1/platform/config/consolidation': 'confirm',
  'PUT /api/v1/platform/config/eval-schedule': 'confirm',
  'PUT /api/v1/platform/config/figma': { never: 'secret' },
  'PUT /api/v1/platform/config/github': { never: 'secret' },
  'PUT /api/v1/platform/config/issue-tracker': { never: 'secret' },
  'PUT /api/v1/platform/config/knowledge-base': { never: 'secret' },
  'PUT /api/v1/platform/config/revalidation': 'confirm',
  'PUT /api/v1/platform/config/settings/:key': 'confirm',
  'PUT /api/v1/platform/config/slack': { never: 'secret' },
  'PUT /api/v1/platform/config/workflow-defaults': 'confirm',
  'PUT /api/v1/platform/credentials/:id': { never: 'secret' },
  'PUT /api/v1/platform/embedding-config': { never: 'secret' },
  'PUT /api/v1/platform/evals/:id/lessons': 'confirm',
  'PUT /api/v1/platform/evals/:id/setup-secrets-repository': { never: 'secret' },
  'PUT /api/v1/platform/harness-profiles/:name/mcp-mappings/:serverName': {
    never: 'trustDecision',
  },
  'PUT /api/v1/platform/model-catalog/:id': 'confirm',
  'PUT /api/v1/platform/scanner-patterns/:id': 'confirm',
  'PUT /api/v1/platform/skills/:id': 'confirm',
  'PUT /api/v1/platform/tool-catalog/:id': { never: 'runsWorkload' },
  'PUT /api/v1/pull-requests/:id/viewed': 'confirm',
  'PUT /api/v1/repositories/:id/credential': { never: 'secret' },
  'PUT /api/v1/repositories/:id/pr-evaluation': { never: 'humanDecision' },
  'PUT /api/v1/repositories/:id/review-routing': { never: 'humanDecision' },
  'PUT /api/v1/repositories/:id/setup/eval-datasets/:datasetId': 'confirm',
  'PUT /api/v1/repositories/:id/setup/secrets/:name': { never: 'secret' },
  'PUT /api/v1/repositories/:id/shares': 'confirm',
  'PUT /api/v1/teams/:id/agent-library/:agentId': 'confirm',
  'PUT /api/v1/teams/:id/credentials/:credId': { never: 'secret' },
  'PUT /api/v1/teams/:id/egress-allowlist': 'confirm',
  'PUT /api/v1/teams/:id/shell-image-allowlist': 'confirm',
  'PUT /api/v1/teams/:teamId/plugins/:name': { never: 'trustDecision' },
  'PUT /api/v1/teams/:teamId/secrets/:name': { never: 'secret' },
  'PUT /api/v1/teams/:teamId/secrets/:name/grants': { never: 'secret' },
  'PUT /api/v1/transcripts/:id/legal-hold': { never: 'destructive' },
  'PUT /api/v1/workflow-runs/:id/transcripts/legal-hold': { never: 'destructive' },
  'PUT /api/v1/workflow-templates/:id/webhook/require-signature': 'confirm',
};

/**
 * Fields a `confirm` route takes that the assistant may never send, whatever the user would
 * confirm. A route-level entry cannot say this: `PATCH /platform/organizations/:orgId` carries
 * harmless edits (a name) beside `isActive`, and deactivating closes every open join request of
 * the organization's teams and blocks approvals there, a decision for the person and not for a
 * tool call acting as them. The refusal reads the request body, so it holds for a change the
 * user confirmed too.
 */
export const ASSISTANT_REFUSED_BODY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'PATCH /api/v1/platform/organizations/:orgId': ['isActive'],
};

/**
 * The body fields of this call the assistant may not send, or an empty list. `pattern` is the
 * route's registered pattern. A body that is not an object names no field.
 */
export function assistantRefusedBodyFields(
  method: string,
  pattern: string | undefined,
  body: unknown
): string[] {
  if (!pattern || body === null || typeof body !== 'object' || Array.isArray(body)) {
    return [];
  }
  const refused = ASSISTANT_REFUSED_BODY_FIELDS[policyKey(method, pattern)] ?? [];
  return refused.filter((field) => Object.hasOwn(body, field));
}

/** The message a refusal by {@link assistantRefusedBodyFields} carries. */
export function assistantRefusedFieldsMessage(fields: readonly string[]): string {
  return `The assistant may not set ${fields.join(', ')} on this route; a person makes that change from the dashboard`;
}

/** The table key for a route: its method and its URL pattern as Fastify registered it. */
export function policyKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

/**
 * Whether the assistant may make this call, and how. `url` is the route's registered pattern
 * (`request.routeOptions.url`), never the request's own URL. HEAD is judged as the GET it mirrors.
 */
export function assistantAccess(method: string, url: string | undefined): AssistantAccess {
  const upper = method.toUpperCase();
  if (upper === 'DELETE' || !url) {
    return 'never';
  }
  const entry = ASSISTANT_ROUTE_POLICY[policyKey(upper === 'HEAD' ? 'GET' : upper, url)];
  if (entry === undefined || typeof entry === 'object') {
    return entry !== undefined && 'read' in entry ? 'read' : 'never';
  }
  return entry;
}

/**
 * The table pattern a concrete path matches for `method`, or undefined. A static segment beats a
 * parameter, as in Fastify's router, so `/workflow-templates/validate` is not read as `/:id`. Used
 * only to refuse a proposal the assistant could never carry out; the call itself is judged against
 * the route Fastify matched (`assistantAccess` with `request.routeOptions.url`).
 */
export function policyPatternFor(method: string, path: string): string | undefined {
  const prefix = `${method.toUpperCase()} `;
  const wanted = path.split('?')[0].split('/');
  let best: { pattern: string; staticSegments: number } | undefined;
  for (const key of Object.keys(ASSISTANT_ROUTE_POLICY)) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const pattern = key.slice(prefix.length);
    const segments = pattern.split('/');
    if (segments.length !== wanted.length) {
      continue;
    }
    let staticSegments = 0;
    const matches = segments.every((segment, i) => {
      if (segment.startsWith(':')) {
        return wanted[i] !== '';
      }
      staticSegments += 1;
      return segment === wanted[i];
    });
    if (matches && (!best || staticSegments > best.staticSegments)) {
      best = { pattern, staticSegments };
    }
  }
  return best?.pattern;
}
