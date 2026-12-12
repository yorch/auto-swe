import {
  type ConnectionType,
  isConnectionType,
  listConnectionTypes,
} from '@auto-swe/shared/lib/connectionTypes';

export interface ConnectionTypeOption {
  label: string;
  value: ConnectionType;
}

/**
 * Connection types the create form offers: the shared registry the gateway
 * validates against, minus `mcp` — MCP servers are created on their own
 * ADMIN-only, SSRF-checked page and the repository route rejects them.
 */
export function selectableConnectionTypes(): ConnectionTypeOption[] {
  return listConnectionTypes()
    .filter((m) => m.key !== 'mcp')
    .map((m) => ({ label: m.label, value: m.key }));
}

/** A stored type the form understands, else `git_repo` (legacy rows carry none). */
export function initialConnectionType(type: unknown): ConnectionType {
  return isConnectionType(type) ? type : 'git_repo';
}

export type ConfigParse =
  | { ok: true; config: Record<string, unknown> | null }
  | { ok: false; error: string };

/**
 * Parse the config textarea. Blank means "no config" (`null`); the caller
 * decides how to send that — omit it on create (the create schema is optional,
 * not nullable) and send `null` on update to clear it.
 */
export function parseConnectionConfig(text: string): ConfigParse {
  if (!text.trim()) {
    return { config: null, ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'Config JSON is invalid', ok: false };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'Config must be a JSON object (e.g. {"key": "value"})', ok: false };
  }
  return { config: parsed as Record<string, unknown>, ok: true };
}

const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|authorization|bearer|credential)/i;

/**
 * Dotted paths of config keys whose names look like credentials. Config is stored as plain JSON
 * and shown to the connection's team, so a match is worth a warning before it is saved.
 */
export function secretLikeConfigKeys(config: unknown, prefix = ''): string[] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return [];
  }
  return Object.entries(config as Record<string, unknown>).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    const nested = secretLikeConfigKeys(value, path);
    return SECRET_KEY.test(key) && typeof value === 'string' && value !== ''
      ? [path, ...nested]
      : nested;
  });
}

export interface ApiTokenField {
  /** The label for a connection that has no token saved yet. */
  label: string;
  /** What the token is and where it goes, for a connection that has none saved yet. */
  hint: string;
}

/**
 * The credential field the connection form shows for `type`, or null for a type that keeps no
 * token of its own. Every connector but a Git repository (which uses the platform's GitHub
 * credential) and an MCP server (its own page) sends the connection's encrypted token, and fails
 * at run time without one, so the form must offer it for each of them.
 */
export function apiTokenField(type: ConnectionType): ApiTokenField | null {
  const stored = 'Stored encrypted and never shown again.';
  switch (type) {
    case 'git_repo':
    case 'mcp':
      return null;
    case 'pagerduty':
      return { hint: `A PagerDuty REST API key. ${stored}`, label: 'REST API key' };
    case 'pagerduty_events':
      return {
        hint: `The integration key of a PagerDuty service's Events API v2 integration. ${stored}`,
        label: 'Routing key',
      };
    case 'notion':
      return {
        hint: `A Notion internal integration secret. Share the pages the workflow reads and writes with that integration. ${stored}`,
        label: 'Integration secret',
      };
    case 'confluence':
      return {
        hint: `An Atlassian API token for the account whose email is in the config below. ${stored}`,
        label: 'API token',
      };
    case 'zendesk':
      return {
        hint: `A Zendesk API token for the agent whose email is in the config below. ${stored}`,
        label: 'API token',
      };
    case 'issue_tracker':
      return {
        hint: `An API token for the tracker account whose email is in the config below. ${stored}`,
        label: 'API token',
      };
    case 'hubspot':
      return { hint: `A HubSpot private app access token. ${stored}`, label: 'Access token' };
    case 'slack_workspace':
      return { hint: `A Slack bot token (xoxb-…). ${stored}`, label: 'Bot token' };
    case 'http_api':
      return {
        hint: `The key or bearer token the API expects; the config says how it is sent. ${stored}`,
        label: 'API key or token',
      };
    default:
      return { hint: `The credential this connector sends. ${stored}`, label: 'API token' };
  }
}
