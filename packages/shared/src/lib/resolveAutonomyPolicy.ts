import { prisma } from '../db.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { normalizeApproverCount } from '../workflow/interpreter.js';
import { type AutonomyRules, getSafeAutonomyRules } from './autonomyPolicy.js';

export type { AutonomyRules };

/** The name the resolver reports when no stored policy applies and the built-in rules decide. */
export const PLATFORM_FALLBACK_POLICY_NAME = 'platform fallback';

/** What a run does for one risk class under a resolved policy. */
export interface EffectiveAutonomyRule {
  decision: 'auto' | 'require_approval';
  /** Distinct approvers needed; 1 when the decision is `auto`. */
  approverCount: number;
}

/**
 * The decision a resolved policy gives a risk class. A class the policy does not name needs approval,
 * and so does any action other than `auto`. `publishOutcome` records this, and the launch form shows it.
 */
export function effectiveAutonomyRule(
  rules: AutonomyRules,
  riskClass: string
): EffectiveAutonomyRule {
  const rule = rules[riskClass] ?? { action: 'require_approval' };
  return {
    approverCount: normalizeApproverCount(rule.approverCount),
    decision: rule.action === 'auto' ? 'auto' : 'require_approval',
  };
}

interface AutonomyPolicyScope {
  id: string;
  isDefault: boolean;
  name: string;
  rules: unknown;
  teamId: string | null;
  templateId: string | null;
}

/** Which level of the cascade a resolution was answered by. */
export type AutonomyPolicySource = 'template' | 'team' | 'global' | 'fallback' | 'ambiguous';

export interface ResolvedAutonomyPolicy {
  name: string;
  rules: AutonomyRules;
  source: AutonomyPolicySource;
  /** The row the rules came from; null for the built-in fallback and an ambiguous scope. */
  policyId: string | null;
}

/** The reads the cascade makes: only `autonomyPolicy.findMany`. */
export type AutonomyPolicyReader = {
  autonomyPolicy: Pick<PrismaClient['autonomyPolicy'], 'findMany'>;
};

function ambiguousPolicy(requestedRiskClass: string | undefined): ResolvedAutonomyPolicy {
  return {
    name: 'ambiguous policy scope',
    policyId: null,
    rules: {
      ...getSafeAutonomyRules(null),
      ...(requestedRiskClass ? { [requestedRiskClass]: { action: 'require_approval' } } : {}),
    },
    source: 'ambiguous',
  };
}

function isTemplateScope(policy: AutonomyPolicyScope, templateId: string): boolean {
  return policy.templateId === templateId && !policy.isDefault && policy.teamId === null;
}

function isTeamScope(policy: AutonomyPolicyScope, teamId: string): boolean {
  return policy.teamId === teamId && policy.isDefault === true && policy.templateId === null;
}

function isGlobalScope(policy: AutonomyPolicyScope): boolean {
  return policy.isDefault === true && policy.teamId === null && policy.templateId === null;
}

function resolved(
  policy: AutonomyPolicyScope,
  source: AutonomyPolicySource,
  requestedRiskClass: string | undefined
): ResolvedAutonomyPolicy {
  return {
    name: policy.name,
    policyId: policy.id,
    rules: getSafeAutonomyRules(policy.rules, { requestedRiskClass }),
    source,
  };
}

/**
 * Resolve the autonomy policy for a run, cascading from most specific to least:
 *   template override → team default → global default → hard-coded fallback.
 *
 * Each level validates that the returned row matches the expected scope, and any
 * malformed stored rules fail closed to `require_approval` for the requested
 * risk class (or the safe hard-coded fallback). More than one row at a level is
 * an ambiguous scope and fails closed the same way.
 *
 * `templateId` null skips the template level: that is the team's own default as a
 * reader sees it, before any template override. `requestedRiskClass` is optional
 * for the same reader, which asks about every class at once.
 */
export async function resolveAutonomyPolicyWith(
  db: AutonomyPolicyReader,
  templateId: string | null,
  teamId: string | null,
  requestedRiskClass?: string
): Promise<ResolvedAutonomyPolicy> {
  if (templateId) {
    const templatePolicies = await db.autonomyPolicy.findMany({
      take: 2,
      where: { isDefault: false, teamId: null, templateId },
    });
    if (templatePolicies.length > 1) {
      return ambiguousPolicy(requestedRiskClass);
    }
    const templatePolicy = templatePolicies[0];
    if (templatePolicy && isTemplateScope(templatePolicy, templateId)) {
      return resolved(templatePolicy, 'template', requestedRiskClass);
    }
  }

  if (teamId) {
    const teamPolicies = await db.autonomyPolicy.findMany({
      take: 2,
      where: { isDefault: true, teamId, templateId: null },
    });
    if (teamPolicies.length > 1) {
      return ambiguousPolicy(requestedRiskClass);
    }
    const teamPolicy = teamPolicies[0];
    if (teamPolicy && isTeamScope(teamPolicy, teamId)) {
      return resolved(teamPolicy, 'team', requestedRiskClass);
    }
  }

  const globalPolicies = await db.autonomyPolicy.findMany({
    take: 2,
    where: { isDefault: true, teamId: null, templateId: null },
  });
  if (globalPolicies.length > 1) {
    return ambiguousPolicy(requestedRiskClass);
  }
  const globalPolicy = globalPolicies[0];
  if (globalPolicy && isGlobalScope(globalPolicy)) {
    return resolved(globalPolicy, 'global', requestedRiskClass);
  }

  return {
    name: PLATFORM_FALLBACK_POLICY_NAME,
    policyId: null,
    rules: getSafeAutonomyRules(null, { requestedRiskClass }),
    source: 'fallback',
  };
}

/**
 * The cascade for one run against the platform database. The worker records this decision, the
 * launch form shows it, and a team's read-only view asks `resolveAutonomyPolicyWith` directly.
 */
export async function resolveAutonomyPolicy(
  templateId: string,
  teamId: string | null,
  requestedRiskClass: string
): Promise<{ name: string; rules: AutonomyRules }> {
  const policy = await resolveAutonomyPolicyWith(prisma, templateId, teamId, requestedRiskClass);
  return { name: policy.name, rules: policy.rules };
}
