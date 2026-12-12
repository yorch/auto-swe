// The resolver lives in shared so the gateway can show a launching user the same rule the worker
// will apply; the worker keeps importing it from here.
export {
  type AutonomyRules,
  effectiveAutonomyRule,
  resolveAutonomyPolicy,
} from '@auto-swe/shared/lib/resolveAutonomyPolicy';
