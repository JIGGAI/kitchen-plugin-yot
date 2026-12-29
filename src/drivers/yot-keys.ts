// Per-tool YOT API key routing.
//
// From 2027-03-01 You'reOnTime retires the shared business API key for
// integrations. Each tool gets its own key, and keys come in two types:
//   - "Export" keys: for paths under /1/api/export/ (reporting/data download)
//   - "API" keys:    for booking and every other /1/api/* request
// The header name (APIKey) and base URLs are unchanged.
//
// Config slots:
//   - apiKey        → API-type key (also the legacy business key until switch)
//   - exportApiKey  → optional Export-type key; falls back to apiKey when unset
//   - reportKeySlot → which slot the Telerik report server's `Key` parameter
//                     uses ('api' by default). YOT's notice does not say which
//                     type the report server expects, so this stays switchable
//                     until it is verified with the real per-tool keys.
//
// Nothing in this module ever returns or logs key material outside
// resolveYotKey(), whose only callers put the value straight into a request.

import type { YotConfig } from '../types';

export type YotKeyFamily = 'api' | 'export' | 'report';
export type YotKeySlot = 'apiKey' | 'exportApiKey';

const API_PREFIX = '/1/api';
const EXPORT_PREFIX = `${API_PREFIX}/export/`;

function hasValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Classify a REST path (with or without the /1/api prefix) into a key family. */
export function classifyYotPath(path: string): 'api' | 'export' {
  const rel = path.startsWith('/') ? path : '/' + path;
  const prefixed = rel.startsWith(API_PREFIX) ? rel : `${API_PREFIX}${rel}`;
  const pathOnly = prefixed.split('?')[0]!.toLowerCase();
  return pathOnly.startsWith(EXPORT_PREFIX) || pathOnly === `${API_PREFIX}/export` ? 'export' : 'api';
}

/** The slot a family is configured to use, before any fallback. */
export function preferredSlot(config: Pick<YotConfig, 'reportKeySlot'>, family: YotKeyFamily): YotKeySlot {
  if (family === 'export') return 'exportApiKey';
  if (family === 'report') return config.reportKeySlot === 'export' ? 'exportApiKey' : 'apiKey';
  return 'apiKey';
}

/** The slot actually used after fallback (export → apiKey while exportApiKey is unset). */
export function effectiveSlot(config: YotConfig, family: YotKeyFamily): YotKeySlot {
  const preferred = preferredSlot(config, family);
  if (preferred === 'exportApiKey' && !hasValue(config.exportApiKey)) return 'apiKey';
  return preferred;
}

/** Key value to send for a request family. Only for building outbound requests. */
export function resolveYotKey(config: YotConfig, family: YotKeyFamily): string {
  const slot = effectiveSlot(config, family);
  return String(config[slot] ?? '');
}

/** Key value for a REST path, routed by classifyYotPath(). */
export function resolveYotKeyForPath(config: YotConfig, path: string): string {
  return resolveYotKey(config, classifyYotPath(path));
}

/**
 * Pick the key-related fields from a stored `yot` plugin_config payload.
 * Returns null when the required apiKey slot is missing (legacy behaviour).
 */
export function readYotKeyFields(parsed: any): Pick<YotConfig, 'apiKey' | 'exportApiKey' | 'reportKeySlot'> | null {
  if (!parsed || !hasValue(parsed.apiKey)) return null;
  const out: Pick<YotConfig, 'apiKey' | 'exportApiKey' | 'reportKeySlot'> = { apiKey: String(parsed.apiKey) };
  if (hasValue(parsed.exportApiKey)) out.exportApiKey = String(parsed.exportApiKey);
  if (parsed.reportKeySlot === 'export' || parsed.reportKeySlot === 'api') out.reportKeySlot = parsed.reportKeySlot;
  return out;
}

const FAMILY_INFO: Record<YotKeyFamily, { keyType: 'API' | 'Export' | 'unverified'; endpoints: string[] }> = {
  api: {
    keyType: 'API',
    endpoints: [
      '/1/api/business',
      '/1/api/locations',
      '/1/api/{locationId}/services',
      '/1/api/{locationId}/staff',
      '/1/api/staff/profile/{id}',
      '/1/api/appointmentsrange',
      '/1/api/clients',
      '/1/api/client/{id}',
      '/1/api/client/save',
    ],
  },
  export: {
    keyType: 'Export',
    endpoints: ['/1/api/export/*'],
  },
  report: {
    keyType: 'unverified',
    endpoints: ['youreontime-reports Telerik parameter discovery (`Key` parameter)'],
  },
};

export type YotKeyDiagnostic = {
  ok: boolean;
  slots: Record<YotKeySlot, { configured: boolean }>;
  families: Array<{
    family: YotKeyFamily;
    keyType: 'API' | 'Export' | 'unverified';
    endpoints: string[];
    preferredSlot: YotKeySlot;
    effectiveSlot: YotKeySlot | null;
    usingFallback: boolean;
  }>;
  warnings: string[];
};

/**
 * Non-secret diagnostic: which slot each request family uses and whether each
 * slot is configured. Never includes key material, lengths, or prefixes.
 */
export function describeYotKeys(config: Partial<YotConfig> | null | undefined): YotKeyDiagnostic {
  const apiConfigured = hasValue(config?.apiKey);
  const exportConfigured = hasValue(config?.exportApiKey);
  const reportKeySlot = config?.reportKeySlot === 'export' ? 'export' : undefined;
  const asConfig = { apiKey: apiConfigured ? 'x' : '', exportApiKey: exportConfigured ? 'x' : undefined, reportKeySlot } as YotConfig;
  const warnings: string[] = [];
  if (!apiConfigured) warnings.push('apiKey (API type) slot is not configured; every YOT REST call and report run will fail.');
  if (!exportConfigured) warnings.push('exportApiKey (Export type) slot is not configured; /1/api/export/* calls fall back to apiKey.');

  const families = (Object.keys(FAMILY_INFO) as YotKeyFamily[]).map((family) => {
    const preferred = preferredSlot(asConfig, family);
    const effective = apiConfigured || (preferred === 'exportApiKey' && exportConfigured) ? effectiveSlot(asConfig, family) : null;
    return {
      family,
      keyType: FAMILY_INFO[family].keyType,
      endpoints: FAMILY_INFO[family].endpoints,
      preferredSlot: preferred,
      effectiveSlot: effective,
      usingFallback: effective !== null && effective !== preferred,
    };
  });

  return {
    ok: apiConfigured,
    slots: { apiKey: { configured: apiConfigured }, exportApiKey: { configured: exportConfigured } },
    families,
    warnings,
  };
}
