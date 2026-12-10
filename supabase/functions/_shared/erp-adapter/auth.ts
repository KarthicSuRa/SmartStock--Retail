// /supabase/functions/_shared/erp-adapter/auth.ts
//
// How SmartStock authenticates to a SAP Gateway. One place decides which
// credentials a connection method needs, where each secret comes from, and
// which headers a request carries, so the adapter, erp-config and erp-preflight
// cannot disagree.
//
// Methods (erp_configurations.auth_method; the CHECK constraint already allows
// all four):
//   oauth2  - OAuth 2.0 client credentials against SAP's own OAuth server
//             (SOAUTH2, /sap/bc/sec/oauth2/token) or SAP BTP / IAS / XSUAA.
//   basic   - technical SAP user + password (HTTP Basic). Simplest for a
//             DEV/QA or rented system.
//   api_key - a static key header, for SAP Business Accelerator Hub sandbox
//             (header "APIKey") or an API-management gateway in front of SAP.
//   x509    - mutual TLS with a client certificate mapped to an SAP user
//             (CERTRULE / SM30 VUSREXTID). Needs Deno.createHttpClient.
//
// Secrets: every secret can be named by an Edge secret (`*_env`, preferred)
// or, where allowed, stored inline in erp_configurations.auth_config, which
// the browser cannot read (migration 0860). Private keys are Edge-secret only.

import { SapConfigurationError } from './errors.ts';

export type SapAuthMethod = 'oauth2' | 'basic' | 'api_key' | 'x509';

export const SAP_AUTH_METHODS: SapAuthMethod[] = ['oauth2', 'basic', 'api_key', 'x509'];

export function normalizeAuthMethod(value: unknown): SapAuthMethod {
  return value === 'basic' || value === 'api_key' || value === 'x509' ? value : 'oauth2';
}

export interface SecretField {
  /** auth_config key holding the value itself (inline storage). */
  inline: string;
  /** auth_config key holding the NAME of a Supabase Edge secret. */
  env: string;
  label: string;
  inlineAllowed: boolean;
  required: boolean;
}

export const SECRET_FIELDS: Record<SapAuthMethod, SecretField[]> = {
  oauth2: [
    { inline: 'client_secret', env: 'client_secret_env', label: 'OAuth client secret', inlineAllowed: true, required: true },
  ],
  basic: [
    { inline: 'password', env: 'password_env', label: 'SAP user password', inlineAllowed: true, required: true },
  ],
  api_key: [
    { inline: 'api_key', env: 'api_key_env', label: 'API key', inlineAllowed: true, required: true },
  ],
  x509: [
    { inline: 'client_cert_pem', env: 'client_cert_env', label: 'client certificate (PEM)', inlineAllowed: false, required: true },
    { inline: 'client_key_pem', env: 'client_key_env', label: 'client private key (PEM)', inlineAllowed: false, required: true },
  ],
};

/** Optional for every method: a CA bundle for SAP systems signed by a private CA. */
export const CA_CERT_FIELD: SecretField = {
  inline: 'ca_cert_pem', env: 'ca_cert_env', label: 'custom CA certificate (PEM)', inlineAllowed: false, required: false,
};

/** auth_config keys that may hold a secret value. Never returned, logged or snapshotted. */
export const INLINE_SECRET_KEYS = new Set([
  'client_secret', 'password', 'api_key', 'client_cert_pem', 'client_key_pem', 'ca_cert_pem',
]);

export const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;

type Env = (name: string) => string | undefined;
const denoEnv: Env = (name) => Deno.env.get(name);

export interface SecretStatus {
  field: string;
  label: string;
  required: boolean;
  source: 'env' | 'inline' | 'none';
  env_name: string | null;
  present: boolean;
}

function fieldsFor(method: SapAuthMethod): SecretField[] {
  return [...SECRET_FIELDS[method], CA_CERT_FIELD];
}

/** Where each secret of a method comes from and whether it is set. Never returns values. */
export function secretStatus(method: SapAuthMethod, auth: Record<string, unknown>, env: Env = denoEnv): SecretStatus[] {
  return fieldsFor(method).map((f) => {
    const envName = typeof auth[f.env] === 'string' && auth[f.env] ? String(auth[f.env]) : null;
    if (envName) {
      return { field: f.inline, label: f.label, required: f.required, source: 'env', env_name: envName, present: Boolean(env(envName)) };
    }
    const inline = typeof auth[f.inline] === 'string' && auth[f.inline] !== '';
    return { field: f.inline, label: f.label, required: f.required, source: inline ? 'inline' : 'none', env_name: null, present: inline };
  });
}

/** Non-secret problems with the connection settings, or null. */
export function validateAuthShape(method: SapAuthMethod, auth: Record<string, unknown>): string | null {
  const str = (k: string) => (typeof auth[k] === 'string' ? (auth[k] as string).trim() : '');
  switch (method) {
    case 'oauth2':
      if (!str('client_id')) return 'OAuth: client_id is required.';
      if (!str('token_url') && !str('cloud_connector_url')) return 'OAuth: token_url is required.';
      return null;
    case 'basic':
      if (!str('username')) return 'Basic: username (the SAP technical user) is required.';
      return null;
    case 'api_key':
      if (str('api_key_header') && !/^[A-Za-z0-9-]+$/.test(str('api_key_header'))) {
        return 'API key: api_key_header may contain only letters, digits and hyphens.';
      }
      return null;
    case 'x509':
      return null;
  }
}

/**
 * Returns auth_config with every Edge-secret reference resolved into its inline
 * key, so the adapter never touches Deno.env again. Throws a configuration
 * error naming the missing secret; never invents a value.
 */
export function resolveAuthSecrets(
  method: SapAuthMethod,
  auth: Record<string, unknown>,
  env: Env = denoEnv,
): Record<string, unknown> {
  const shape = validateAuthShape(method, auth);
  if (shape) throw new SapConfigurationError(shape);

  const resolved: Record<string, unknown> = { ...auth };
  for (const status of secretStatus(method, auth, env)) {
    const field = fieldsFor(method).find((f) => f.inline === status.field)!;
    if (status.source === 'env') {
      if (!status.present) {
        throw new SapConfigurationError(
          `Edge secret '${status.env_name}' (${status.label}) referenced by erp_configurations.auth_config.${field.env} is not set.`,
        );
      }
      resolved[field.inline] = env(status.env_name!);
    } else if (status.source === 'inline' && !field.inlineAllowed) {
      throw new SapConfigurationError(
        `The ${status.label} must be supplied through an Edge secret (auth_config.${field.env}), not stored inline.`,
      );
    } else if (status.source === 'none' && status.required) {
      throw new SapConfigurationError(
        `SAP ${method} connection needs a ${status.label}. Set auth_config.${field.env} to the name of a Supabase Edge secret.`,
      );
    }
  }
  return resolved;
}

/** Copy of auth_config without secret values: safe for snapshots, audit rows and API responses. */
export function redactAuthConfig(auth: unknown): Record<string, unknown> {
  if (!auth || typeof auth !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(auth as Record<string, unknown>)) {
    if (!INLINE_SECRET_KEYS.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Static request credentials for the non-OAuth methods. OAuth bearer tokens are
 * fetched and cached by the adapter itself (it owns retry/token lifetime).
 * Expects secrets already resolved (resolveAuthSecrets / AdapterFactory); falls
 * back to Edge secrets for directly constructed adapters.
 */
export class SapRequestAuth {
  private client: unknown | null | undefined;

  constructor(
    readonly method: SapAuthMethod,
    private readonly auth: Record<string, unknown>,
    private readonly env: Env = denoEnv,
  ) {}

  /** The secret value for a field, inline or from its Edge secret. */
  secret(inlineKey: string): string | undefined {
    const field = fieldsFor(this.method).find((f) => f.inline === inlineKey);
    const inline = this.auth[inlineKey];
    if (typeof inline === 'string' && inline) return inline;
    const envName = field ? this.auth[field.env] : undefined;
    return typeof envName === 'string' && envName ? this.env(envName) : undefined;
  }

  /** Headers for basic / api_key; empty for x509 (the TLS handshake authenticates). */
  staticHeaders(): Record<string, string> {
    switch (this.method) {
      case 'basic': {
        const user = String(this.auth.username ?? '').trim();
        const password = this.secret('password');
        if (!user || !password) {
          throw new SapConfigurationError('SAP Basic authentication needs auth_config.username and a password (password_env).');
        }
        return { Authorization: `Basic ${base64Utf8(`${user}:${password}`)}` };
      }
      case 'api_key': {
        const key = this.secret('api_key');
        if (!key) throw new SapConfigurationError('SAP API-key authentication needs auth_config.api_key_env.');
        const header = String(this.auth.api_key_header ?? '').trim() || 'APIKey';
        return { [header]: key };
      }
      default:
        return {};
    }
  }

  /**
   * A Deno HTTP client carrying the client certificate (x509) and/or a custom
   * CA bundle, or undefined when plain fetch suffices.
   */
  httpClient(): unknown | undefined {
    if (this.client !== undefined) return this.client ?? undefined;

    const ca = this.secret('ca_cert_pem');
    const cert = this.method === 'x509' ? this.secret('client_cert_pem') : undefined;
    const key = this.method === 'x509' ? this.secret('client_key_pem') : undefined;

    if (this.method === 'x509' && (!cert || !key)) {
      throw new SapConfigurationError(
        'SAP X.509 authentication needs a client certificate and private key (auth_config.client_cert_env / client_key_env).',
      );
    }
    if (!cert && !ca) {
      this.client = null;
      return undefined;
    }

    const create = (Deno as unknown as { createHttpClient?: (o: Record<string, unknown>) => unknown }).createHttpClient;
    if (typeof create !== 'function') {
      throw new SapConfigurationError(
        'This Edge runtime does not support custom TLS settings (Deno.createHttpClient is unavailable), so ' +
        (cert ? 'client-certificate (X.509) authentication' : 'a custom CA certificate') +
        ' cannot be used here. Use OAuth or Basic over a publicly trusted certificate instead.',
      );
    }
    const options: Record<string, unknown> = {};
    if (ca) options.caCerts = [ca];
    // Deno 2 uses cert/key; Deno 1.x used certChain/privateKey.
    if (cert && key) Object.assign(options, { cert, key, certChain: cert, privateKey: key });
    this.client = create(options);
    return this.client;
  }

  /** Extra fetch init (custom TLS client) to spread into every SAP request. */
  fetchInit(): RequestInit {
    const client = this.httpClient();
    return client ? ({ client } as unknown as RequestInit) : {};
  }
}

function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
