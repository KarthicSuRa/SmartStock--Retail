// /supabase/functions/_shared/erp-adapter/factory.ts

import { ERPConfig, IERPAdapter } from './types.ts';
import { SAPAdapter } from './sap-adapter.ts';
import { MockAdapter } from './mock-adapter.ts';
import { SapConfigurationError } from './errors.ts';
import { normalizeAuthMethod, resolveAuthSecrets } from './auth.ts';

export class AdapterFactory {
  /**
   * Resolves every secret the connection method needs (OAuth client secret,
   * Basic password, API key, client certificate/key, optional CA bundle) from
   * Edge secrets, and fails with a configuration error naming the missing one.
   * Secrets live in Edge secrets so a database read cannot expose them and
   * rotation does not need a row update. See auth.ts for the methods.
   */
  private static resolveSapAuth(config: ERPConfig): ERPConfig {
    if (config.erp_type !== 'sap_s4hana' && config.erp_type !== 'sap_ecc') return config;

    const method = normalizeAuthMethod(config.auth_method);
    const auth = (config.auth_config ?? {}) as unknown as Record<string, unknown>;
    const resolved = resolveAuthSecrets(method, auth);
    return { ...config, auth_method: method, auth_config: resolved as unknown as ERPConfig['auth_config'] };
  }

  /** The erp_configurations id behind an adapter; null for the local mock fallback. */
  static configIdOf(adapter: IERPAdapter): string | null {
    const id = (adapter as unknown as { config?: { id?: string } }).config?.id ?? null;
    return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
  }

  static createAdapter(config: ERPConfig): IERPAdapter {
    switch (config.erp_type) {
      case 'sap_s4hana':
      case 'sap_ecc':
        return new SAPAdapter(this.resolveSapAuth(config));
      
      case 'mock':
        return new MockAdapter(config);
      
      // Future adapters:
      // case 'netsuite':
      //   return new NetSuiteAdapter(config);
      // case 'dynamics365':
      //   return new DynamicsAdapter(config);
      
      default:
        throw new Error(`Unsupported ERP type: ${config.erp_type}`);
    }
  }

  static async getAdapterForTenant(tenantId: string, supabaseClient: any): Promise<IERPAdapter> {
    // Fetch ERP config from Supabase
    const { data, error } = await supabaseClient
      .from('erp_configurations')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('connection_status', 'active')
      .single();

    if (error || !data) {
      // The mock adapter returns invented materials and stock. Using it silently
      // would write fake data into tables that are meant to mirror SAP, so it
      // is only allowed when explicitly enabled for local development.
      if (Deno.env.get('ALLOW_MOCK_ERP') !== 'true') {
        throw new SapConfigurationError(
          `No active SAP connection is configured for tenant ${tenantId}. Create and activate an erp_configurations row ` +
          `(run erp-preflight first). Set ALLOW_MOCK_ERP=true only on local development projects to use the mock adapter.`,
        );
      }
      console.warn(`No active ERP configuration found for tenant ${tenantId}. ALLOW_MOCK_ERP=true: using the Mock ERP adapter.`);
      const defaultConfig: ERPConfig = {
        id: 'default-mock',
        tenant_id: tenantId,
        erp_type: 'mock',
        base_url: 'https://mock-erp.local',
        auth_method: 'basic',
        auth_config: { username: 'mock', password: 'mock' },
        connection_status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      return this.createAdapter(defaultConfig);
    }

    return this.createAdapter(data as ERPConfig);
  }
}
