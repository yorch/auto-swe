import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Array form: order-sensitive prefix matching. Subpath aliases MUST come
    // before the bare '@auto-swe/shared' alias or they'll be shadowed.
    // Maps subpaths to source .ts so vitest doesn't need a prior build.
    alias: [
      {
        find: '@auto-swe/shared/lib/repoConfigFiles',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoConfigFiles.ts'),
      },
      {
        find: '@auto-swe/shared/lib/setupBlocker',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/setupBlocker.ts'),
      },
      {
        find: '@auto-swe/shared/lib/reviewLaunch',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/reviewLaunch.ts'),
      },
      {
        find: '@auto-swe/shared/lib/codeReview',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/codeReview.ts'),
      },
      {
        find: '@auto-swe/shared/agentKeys',
        replacement: path.resolve(__dirname, 'packages/shared/src/agentKeys.ts'),
      },
      {
        find: '@auto-swe/shared/db',
        replacement: path.resolve(__dirname, 'packages/shared/src/db.ts'),
      },
      {
        find: '@auto-swe/shared/lib/channelBudget',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/channelBudget.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentPrompts',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentPrompts.ts'),
      },
      {
        find: '@auto-swe/shared/lib/stableJson',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/stableJson.ts'),
      },
      {
        find: '@auto-swe/shared/lib/assistantAction',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/assistantAction.ts'),
      },
      {
        find: '@auto-swe/shared/lib/assistantConversation',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/assistantConversation.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runTitle',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runTitle.ts'),
      },
      {
        find: '@auto-swe/shared/lib/docFiles',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/docFiles.ts'),
      },
      {
        find: '@auto-swe/shared/lib/docSearch',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/docSearch.ts'),
      },
      {
        find: '@auto-swe/shared/lib/docToc',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/docToc.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentLineageLock',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentLineageLock.ts'),
      },
      {
        find: '@auto-swe/shared/lib/workflowId',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/workflowId.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runEffects',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runEffects.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runTrigger',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runTrigger.ts'),
      },
      {
        find: '@auto-swe/shared/lib/securityTraceTags',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/securityTraceTags.ts'),
      },
      {
        find: '@auto-swe/shared/lib/temporalTracing',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/temporalTracing.ts'),
      },
      {
        find: '@auto-swe/shared/lib/artifactStore',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/artifactStore.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runEvidence',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runEvidence.ts'),
      },
      {
        find: '@auto-swe/shared/lib/previewConfig',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/previewConfig.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoSetup',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoSetup.ts'),
      },
      {
        find: /^@auto-swe\/shared\/lib\/transcripts\/(.*)$/,
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/transcripts/$1.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prTitle',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prTitle.ts'),
      },
      {
        find: '@auto-swe/shared/lib/pullRequestOutcomes',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/pullRequestOutcomes.ts'),
      },
      {
        find: '@auto-swe/shared/lib/pullRequest',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/pullRequest.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prFeedback',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prFeedback.ts'),
      },
      {
        find: '@auto-swe/shared/lib/guardedDispatcher',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/guardedDispatcher.ts'),
      },
      {
        find: '@auto-swe/shared/lib/egressPolicy',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/egressPolicy.ts'),
      },
      {
        find: '@auto-swe/shared/lib/infraErrorHint',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/infraErrorHint.ts'),
      },
      {
        find: '@auto-swe/shared/lib/crypto',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/crypto.ts'),
      },
      {
        find: '@auto-swe/shared/lib/reportDigestUnsubscribe',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/reportDigestUnsubscribe.ts'),
      },
      {
        find: '@auto-swe/shared/lib/shellAudit',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/shellAudit.ts'),
      },
      {
        find: '@auto-swe/shared/lib/tenantGuard',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/tenantGuard.ts'),
      },
      {
        find: '@auto-swe/shared/lib/requestInFlight',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/requestInFlight.ts'),
      },
      {
        find: '@auto-swe/shared/lib/sameRepositoryIds',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/sameRepositoryIds.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubHostScope',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubHostScope.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubHostCredential',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubHostCredential.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubInstallation',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubInstallation.ts'),
      },
      {
        find: '@auto-swe/shared/lib/connectionCredential',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/connectionCredential.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubPermission',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubPermission.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubIdentityCheck',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubIdentityCheck.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoAccessProjection',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoAccessProjection.ts'),
      },
      {
        find: '@auto-swe/shared/lib/accessActor',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/accessActor.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoAccessDecision',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoAccessDecision.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoAccessGate',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoAccessGate.ts'),
      },
      {
        find: '@auto-swe/shared/lib/slackRepoAccess',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/slackRepoAccess.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoMembership',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoMembership.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoPermission',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoPermission.ts'),
      },
      {
        find: '@auto-swe/shared/lib/githubAccountId',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/githubAccountId.ts'),
      },
      {
        find: '@auto-swe/shared/lib/keyRotation',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/keyRotation.ts'),
      },
      {
        find: '@auto-swe/shared/lib/credentialScope',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/credentialScope.ts'),
      },
      {
        find: '@auto-swe/shared/lib/canary',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/canary.ts'),
      },
      {
        find: '@auto-swe/shared/lib/systemConfig',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/systemConfig.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentTraceRollup',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentTraceRollup.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runActiveWorkflows',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runActiveWorkflows.ts'),
      },
      {
        find: '@auto-swe/shared/lib/outcomeReport',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/outcomeReport.ts'),
      },
      {
        find: '@auto-swe/shared/lib/rollupBuiltDays',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/rollupBuiltDays.ts'),
      },
      {
        find: '@auto-swe/shared/lib/billing',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/billing.ts'),
      },
      {
        find: '@auto-swe/shared/lib/budgetStatus',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/budgetStatus.ts'),
      },
      {
        find: '@auto-swe/shared/lib/budgetForecast',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/budgetForecast.ts'),
      },
      {
        find: '@auto-swe/shared/lib/plainText',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/plainText.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runPlanAgentPins',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runPlanAgentPins.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runPlanSweep',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runPlanSweep.ts'),
      },
      {
        find: '@auto-swe/shared/lib/slackRunPlanToken',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/slackRunPlanToken.ts'),
      },
      {
        find: '@auto-swe/shared/lib/slackAgentRunToken',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/slackAgentRunToken.ts'),
      },
      {
        find: '@auto-swe/shared/lib/slackAgentRunStatusText',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/slackAgentRunStatusText.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runPlanWorkflows',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runPlanWorkflows.ts'),
      },
      {
        find: '@auto-swe/shared/lib/plannedRun',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/plannedRun.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentRunFailure',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentRunFailure.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentRunAdmission',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentRunAdmission.ts'),
      },
      {
        find: '@auto-swe/shared/lib/orchestrationTokenKey',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/orchestrationTokenKey.ts'),
      },
      {
        find: '@auto-swe/shared/lib/orchestrationApi',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/orchestrationApi.ts'),
      },
      {
        find: '@auto-swe/shared/lib/sse',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/sse.ts'),
      },
      {
        find: '@auto-swe/shared/lib/orchestration',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/orchestration.ts'),
      },
      {
        find: '@auto-swe/shared/lib/agentRun',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/agentRun.ts'),
      },
      {
        find: '@auto-swe/shared/lib/channelTask',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/channelTask.ts'),
      },
      {
        find: '@auto-swe/shared/lib/taskName',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/taskName.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ticketId',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ticketId.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ticketBrief',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ticketBrief.ts'),
      },
      {
        find: '@auto-swe/shared/lib/fenceText',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/fenceText.ts'),
      },
      {
        find: '@auto-swe/shared/lib/workflowCatalog',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/workflowCatalog.ts'),
      },
      {
        find: '@auto-swe/shared/lib/skillScanner',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/skillScanner.ts'),
      },
      {
        find: '@auto-swe/shared/lib/memoryForget',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/memoryForget.ts'),
      },
      {
        find: '@auto-swe/shared/lib/gitIdentityName',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/gitIdentityName.ts'),
      },
      {
        find: '@auto-swe/shared/lib/skillRevision',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/skillRevision.ts'),
      },
      {
        find: '@auto-swe/shared/lib/skillSourceSync',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/skillSourceSync.ts'),
      },
      {
        find: '@auto-swe/shared/lib/needsInputAsk',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/needsInputAsk.ts'),
      },
      {
        find: '@auto-swe/shared/lib/needsInput',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/needsInput.ts'),
      },
      {
        find: '@auto-swe/shared/lib/harnessProfile',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/harnessProfile/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/marketplace',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/marketplace/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/skillSource',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/skillSource/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/seedPlaceholder',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/seedPlaceholder.ts'),
      },
      {
        find: '@auto-swe/shared/lib/gitCredentialState',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/gitCredentialState.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ciLogScreen',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ciLogScreen.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignRecipes',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignRecipes.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignOutcome',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignOutcome.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignState',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignState.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignApi',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignApi.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignSpend',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignSpend.ts'),
      },
      {
        find: '@auto-swe/shared/lib/campaignTokenKey',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/campaignTokenKey.ts'),
      },
      {
        find: '@auto-swe/shared/lib/testIntegrity',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/testIntegrity.ts'),
      },
      {
        find: '@auto-swe/shared/automation',
        replacement: path.resolve(__dirname, 'packages/shared/src/automation/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ciTrigger',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ciTrigger.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prEvaluation',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prEvaluation/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prEvaluationEvidence',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prEvaluationEvidence.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prEvaluationPlatformPr',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prEvaluationPlatformPr.ts'),
      },
      {
        find: '@auto-swe/shared/lib/prEvaluationWorkflow',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/prEvaluationWorkflow.ts'),
      },
      {
        find: '@auto-swe/shared/lib/canonicalPath',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/canonicalPath.ts'),
      },
      {
        find: '@auto-swe/shared/lib/runCallbacks',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/runCallbacks.ts'),
      },
      {
        find: '@auto-swe/shared/lib/automationLedger',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/automationLedger.ts'),
      },
      {
        find: '@auto-swe/shared/lib/webhookSigning',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/webhookSigning.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ciWorkflowFile',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ciWorkflowFile.ts'),
      },
      {
        find: '@auto-swe/shared/lib/gitRef',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/gitRef.ts'),
      },
      {
        find: '@auto-swe/shared/lib/regexSafety',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/regexSafety.ts'),
      },
      {
        find: '@auto-swe/shared/lib/deploymentAgents',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/deploymentAgents.ts'),
      },
      {
        find: '@auto-swe/shared/lib/credentialCoverage',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/credentialCoverage.ts'),
      },
      {
        find: '@auto-swe/shared/lib/credentialDestination',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/credentialDestination.ts'),
      },
      {
        find: '@auto-swe/shared/lib/modelSpec',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/modelSpec.ts'),
      },
      {
        find: '@auto-swe/shared/lib/builtinModels',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/builtinModels.ts'),
      },
      {
        find: '@auto-swe/shared/lib/toolCatalog',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/toolCatalog.ts'),
      },
      {
        find: '@auto-swe/shared/lib/toolsFile',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/toolsFile.ts'),
      },
      {
        find: '@auto-swe/shared/lib/onboardingPrWorkflow',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/onboardingPrWorkflow.ts'),
      },
      {
        find: '@auto-swe/shared/lib/onboardingPr',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/onboardingPr.ts'),
      },
      {
        find: '@auto-swe/shared/scannerPatterns',
        replacement: path.resolve(__dirname, 'packages/shared/src/scannerPatterns/index.ts'),
      },
      {
        find: '@auto-swe/shared/lib/regexExec',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/regexExec.ts'),
      },
      {
        find: '@auto-swe/shared/lib/connectionGuards',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/connectionGuards.ts'),
      },
      {
        find: '@auto-swe/shared/lib/connectionTypes',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/connectionTypes.ts'),
      },
      {
        find: '@auto-swe/shared/lib/outcomePublishers',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/outcomePublishers.ts'),
      },
      {
        find: '@auto-swe/shared/lib/resolveAutonomyPolicy',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/resolveAutonomyPolicy.ts'),
      },
      {
        find: '@auto-swe/shared/lib/autonomyPolicy',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/autonomyPolicy.ts'),
      },
      {
        find: '@auto-swe/shared/lib/workspaceProviders',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/workspaceProviders.ts'),
      },
      {
        find: '@auto-swe/shared/lib/manifestParsers',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/manifestParsers.ts'),
      },
      // Order matters: 'repoDependency' is a prefix of both 'repoDependencyMatch'
      // and 'repoDependencyResolver', so the longer finds MUST come first.
      {
        find: '@auto-swe/shared/lib/teamJoinRequests',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/teamJoinRequests.ts'),
      },
      {
        find: '@auto-swe/shared/lib/knowledgeBaseResolution',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/knowledgeBaseResolution.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoDependencyResolver',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoDependencyResolver.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoDependencyMatch',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoDependencyMatch.ts'),
      },
      {
        find: '@auto-swe/shared/lib/repoDependency',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/repoDependency.ts'),
      },
      {
        find: '@auto-swe/shared/lib/executorImage',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/executorImage.ts'),
      },
      {
        find: '@auto-swe/shared/lib/stackDetection',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/stackDetection.ts'),
      },
      {
        find: '@auto-swe/shared/lib/lockfileAllowlist',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/lockfileAllowlist.ts'),
      },
      {
        find: '@auto-swe/shared/lib/packageRegistry',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/packageRegistry.ts'),
      },
      {
        find: '@auto-swe/shared/lib/goModuleAllowlist',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/goModuleAllowlist.ts'),
      },
      {
        find: '@auto-swe/shared/lib/pypiAllowlist',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/pypiAllowlist.ts'),
      },
      {
        find: '@auto-swe/shared/lib/guardedFetch',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/guardedFetch.ts'),
      },
      {
        find: '@auto-swe/shared/lib/mcpHeaders',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/mcpHeaders.ts'),
      },
      {
        find: '@auto-swe/shared/lib/qodoConnection',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/qodoConnection.ts'),
      },
      {
        find: '@auto-swe/shared/lib/ssrfGuard',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/ssrfGuard.ts'),
      },
      {
        find: '@auto-swe/shared/lib/modelDiscovery',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/modelDiscovery.ts'),
      },
      {
        find: '@auto-swe/shared/lib/modelFamily',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/modelFamily.ts'),
      },
      {
        find: '@auto-swe/shared/lib/modelPriceList',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/modelPriceList.ts'),
      },
      {
        find: '@auto-swe/shared/lib/modelSuggestions',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/modelSuggestions.ts'),
      },
      {
        find: '@auto-swe/shared/lib/scannerCache',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/scannerCache.ts'),
      },
      {
        find: '@auto-swe/shared/lib/inputSchema',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/inputSchema.ts'),
      },
      {
        find: '@auto-swe/shared/lib/triggerMapping',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/triggerMapping.ts'),
      },
      {
        find: '@auto-swe/shared/lib/trackerSync',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/trackerSync.ts'),
      },
      {
        find: '@auto-swe/shared/lib/trackerWrite',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/trackerWrite.ts'),
      },
      {
        find: '@auto-swe/shared/lib/telemetry',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/telemetry.ts'),
      },
      {
        find: '@auto-swe/shared/lib/syncBuiltins',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/syncBuiltins.ts'),
      },
      {
        // Broad alias covers registry, adf, providers/*, and any future subpaths.
        // Must come before the bare @auto-swe/shared catch-all.
        find: '@auto-swe/shared/lib/integrations',
        replacement: path.resolve(__dirname, 'packages/shared/src/lib/integrations'),
      },
      {
        // Broad alias covers config/index, cache, registry, permissions,
        // resolveSetting, types, and any future subpaths. Must come before the
        // bare @auto-swe/shared catch-all.
        find: '@auto-swe/shared/config',
        replacement: path.resolve(__dirname, 'packages/shared/src/config'),
      },
      {
        // Must come before the bare @auto-swe/shared catch-all.
        find: '@auto-swe/shared/permissions',
        replacement: path.resolve(__dirname, 'packages/shared/src/permissions'),
      },
      {
        find: '@auto-swe/shared/types/api',
        replacement: path.resolve(__dirname, 'packages/shared/src/types/api.ts'),
      },
      {
        find: '@auto-swe/shared/types/workflow',
        replacement: path.resolve(__dirname, 'packages/shared/src/types/workflow.ts'),
      },
      {
        find: '@auto-swe/shared/bundle',
        replacement: path.resolve(__dirname, 'packages/shared/src/bundle/index.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/spec',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/spec.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/expr',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/expr.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/registry-types',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/registry-types.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/codemod',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/codemod.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/interpreter',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/interpreter.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/signalSlots',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/signalSlots.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/stepRegistry',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/stepRegistry.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/costEstimator',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/costEstimator.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/testHelpers',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/testHelpers.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/inventory',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/inventory.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/runAttribution',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/runAttribution.ts'),
      },
      {
        find: '@auto-swe/shared/workflow/runPlan',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/runPlan/index.ts'),
      },
      {
        find: '@auto-swe/shared/workflow',
        replacement: path.resolve(__dirname, 'packages/shared/src/workflow/index.ts'),
      },
      {
        find: '@auto-swe/shared',
        replacement: path.resolve(__dirname, 'packages/shared/src/index.ts'),
      },
      // Web package internal alias — Next.js reads this from tsconfig paths,
      // but vitest doesn't, so the React component tests need it spelled out
      // here. Mirrors `packages/web/tsconfig.json` ("@/*" -> "./src/*").
      {
        find: /^@\/(.*)$/,
        replacement: path.resolve(__dirname, 'packages/web/src/$1'),
      },
    ],
  },
  test: {
    coverage: {
      exclude: [
        '**/*.test.ts',
        '**/prisma/migrations/**',
        // Generated Prisma client (~106k lines) — not hand-written, not unit-testable.
        '**/generated/**',
        '**/*.d.ts',
        // Type-only barrels and entrypoints with no branching logic to cover.
        '**/index.ts',
        '**/prisma/seed.ts',
      ],
      include: ['packages/*/src/**/*.ts'],
      provider: 'v8',
      // Floors set a couple points below the measured coverage of hand-written
      // code (lines ~59%, branches ~53%, functions ~49%) so a regression fails
      // CI without the buffer being brittle. Ratchet upward as coverage grows.
      thresholds: { branches: 51, functions: 47, lines: 57, statements: 57 },
    },
    // Some modules (e.g. @auto-swe/shared/db) construct a PrismaClient at import
    // time and require DATABASE_URL to be set. PrismaClient connects lazily, so a
    // dummy DSN is enough for tests that mock prisma or decorate a fake one — it
    // just keeps the import-time guard from throwing. Mirrors the CI env.
    env: {
      DATABASE_URL:
        process.env.DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test?schema=public',
    },
    environment: 'node',
    globals: true,
    // Default `.test.ts` is Node; React component tests are `.test.tsx` and
    // opt into jsdom via a `// @vitest-environment jsdom` pragma at the top
    // of each file. (The deprecated `environmentMatchGlobs` got replaced by
    // the `projects` API in vitest 3.x; per-file pragmas keep the config flat.)
    // `site/` is a workspace but not a package, and its build scripts are plain
    // ESM rather than TypeScript, so neither of the `packages/*` globs reaches
    // them. Without this line the docs-site tests are collected by nothing and
    // the suite passes without running them.
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.tsx',
      'site/scripts/**/*.test.mjs',
      // Root build/CI scripts are plain ESM too; same reason as site/scripts above.
      'scripts/**/*.test.mjs',
    ],
    // Anchor test discovery to the worktree directory (not the CWD from which
    // vitest is invoked) so the correct test files are found when running from
    // the main repo root.
    root: __dirname,
    // Lets suites that stub `globalThis.fetch` keep working under the pinned dispatcher.
    setupFiles: ['./vitest.setup.ts'],
    // CI runs the whole suite under v8 coverage on shared runners, which slows a CPU-bound test
    // by a factor of ten or more, so vitest's 5 s default failed tests that take well under a
    // second on a developer machine (the huge-PR brief test failed one run in ten). The limit
    // only bounds a hung test: a test that finishes returns at once whatever this is. jsdom
    // suites raise it again to 20 s in vitest.setup.ts.
    testTimeout: 15_000,
  },
});
