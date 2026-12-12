import { prisma } from '../db.js';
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
  isDefault: boolean;
  name: string;
  rules: unknown;
  teamId: string | null;
  templateId: string | null;
}

function ambiguousPolicy(requestedRiskClass: string): { name: string; rules: AutonomyRules } {
  return {
    name: 'ambiguous policy scope',
    rules: {
      ...getSafeAutonomyRules(null),
      [requestedRiskClass]: { action: 'require_approval' },
    },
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

/**
 * Resolve the autonomy policy for a run, cascading from most specific to least:
 *   template override → team default → global default → hard-coded fallback.
 *
 * Each level validates that the returned row matches the expected scope, and any
 * malformed stored rules fail closed to `require_approval` for the requested
 * risk class (or the safe hard-coded fallback).
 */
export async function resolveAutonomyPolicy(
  templateId: string,
  teamId: string | null,
  requestedRiskClass: string
): Promise<{ name: string; rules: AutonomyRules }> {
  const templatePolicies = await prisma.autonomyPolicy.findMany({
    take: 2,
    where: { isDefault: false, teamId: null, templateId },
  });
  if (templatePolicies.length > 1) {
    return ambiguousPolicy(requestedRiskClass);
  }
  const templatePolicy = templatePolicies[0];
  if (templatePolicy && isTemplateScope(templatePolicy, templateId)) {
    return {
      name: templatePolicy.name,
      rules: getSafeAutonomyRules(templatePolicy.rules, { requestedRiskClass }),
    };
  }

  if (teamId) {
    const teamPolicies = await prisma.autonomyPolicy.findMany({
      take: 2,
      where: { isDefault: true, teamId, templateId: null },
    });
    if (teamPolicies.length > 1) {
      return ambiguousPolicy(requestedRiskClass);
    }
    const teamPolicy = teamPolicies[0];
    if (teamPolicy && isTeamScope(teamPolicy, teamId)) {
      return {
        name: teamPolicy.name,
        rules: getSafeAutonomyRules(teamPolicy.rules, { requestedRiskClass }),
      };
    }
  }

  const globalPolicies = await prisma.autonomyPolicy.findMany({
    take: 2,
    where: { isDefault: true, teamId: null, templateId: null },
  });
  if (globalPolicies.length > 1) {
    return ambiguousPolicy(requestedRiskClass);
  }
  const globalPolicy = globalPolicies[0];
  if (globalPolicy && isGlobalScope(globalPolicy)) {
    return {
      name: globalPolicy.name,
      rules: getSafeAutonomyRules(globalPolicy.rules, { requestedRiskClass }),
    };
  }

  return {
    name: PLATFORM_FALLBACK_POLICY_NAME,
    rules: getSafeAutonomyRules(null, { requestedRiskClass }),
  };
}
