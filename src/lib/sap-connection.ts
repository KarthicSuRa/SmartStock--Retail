// /src/lib/sap-connection.ts
// What the SAP connection guide and the SAP settings form tell an administrator.
// Kept in one place so the form's hints and the guide cannot drift apart.
//
// Source of truth for behaviour: supabase/functions/_shared/erp-adapter/auth.ts
// (connection methods) and sap-adapter.ts (services). Policy: docs/DECISIONS.md
// decision 0 — SmartStock reads SAP and writes only purchase requisitions.

export type SapAuthMethod = 'oauth2' | 'basic' | 'api_key' | 'x509';

export interface SapMethodInfo {
  id: SapAuthMethod;
  label: string;
  short: string;
  bestFor: string;
  caveat?: string;
  /** Steps for the SAP Basis / security team. */
  sapSteps: string[];
  /** What to enter in SmartStock. */
  appSteps: string[];
  /** Default Edge secret name(s) suggested in the form. */
  secretEnvDefault?: string;
}

export const SAP_METHODS: SapMethodInfo[] = [
  {
    id: 'basic',
    label: 'Basic (technical user + password)',
    short: 'Basic',
    bestFor: 'Test, DEV/QA and rented SAP systems. The quickest way to connect.',
    caveat: 'Use only over HTTPS. Prefer OAuth or a certificate for production.',
    sapSteps: [
      'SU01: create a technical user, e.g. SMARTSTOCK_INT, with user type "System" (no dialog logon, password does not expire).',
      'PFCG: give it a role with the authorizations listed under "Authorizations" below (S_SERVICE for each service).',
      'SICF: make sure /sap/opu/odata allows logon with user and password (the standard logon procedure does).',
      'Tell SmartStock the user name and password, and the SAP client (MANDT) the user lives in.',
    ],
    appSteps: [
      'Connection method: Basic. User name: the technical user.',
      'Store the password as an Edge secret: npx supabase secrets set SAP_PASSWORD="…", and enter SAP_PASSWORD as the secret name.',
      'SAP client: the three-digit client, e.g. 100.',
    ],
    secretEnvDefault: 'SAP_PASSWORD',
  },
  {
    id: 'oauth2',
    label: 'OAuth 2.0 client credentials',
    short: 'OAuth 2.0',
    bestFor: 'Production. SAP S/4HANA Cloud, on-premise systems with OAuth (SOAUTH2), or SAP BTP / IAS in front of SAP.',
    caveat:
      'On-premise SAP: check that SOAUTH2 offers the "Client Credentials" grant in your release. If it only offers SAML bearer or authorization code, use Basic or X.509 instead.',
    sapSteps: [
      'On-premise: SU01 create a System user (its name is the OAuth client ID); /IWFND/MAINT_SERVICE enable OAuth for each service; SOAUTH2 register the client with grant type Client Credentials and assign the services\' scopes. Token URL: https://<host>:<port>/sap/bc/sec/oauth2/token.',
      'S/4HANA Cloud: create a Communication User, a Communication System for SmartStock (inbound, OAuth 2.0 client credentials), and a Communication Arrangement for each scenario listed under "Services".',
      'SAP BTP / IAS: create the OAuth client there; the token URL is the BTP/IAS one (…/oauth/token).',
    ],
    appSteps: [
      'Connection method: OAuth 2.0. Enter the token URL, client ID and, if SAP requires it, the scope.',
      'Store the client secret as an Edge secret: npx supabase secrets set SAP_CLIENT_SECRET="…".',
      'If the token server rejects the request, switch "Send client credentials" to "In request body".',
    ],
    secretEnvDefault: 'SAP_CLIENT_SECRET',
  },
  {
    id: 'api_key',
    label: 'API key',
    short: 'API key',
    bestFor:
      'SAP Business Accelerator Hub sandbox (sample data, to check the integration end to end without a system), or an API gateway (SAP API Management, Azure APIM, …) that holds the SAP credentials itself.',
    caveat:
      'The public sandbox is read-only and shared: write checks in Test Connection will fail there, and no requisition can be created.',
    sapSteps: [
      'Sandbox: log on at api.sap.com and copy your API key ("Show API Key"). Base URL: https://sandbox.api.sap.com/s4hanacloud. No SAP client.',
      'API gateway: publish the SAP OData services through the gateway and issue SmartStock a key. Note which header carries it.',
    ],
    appSteps: [
      'Connection method: API key. Header name: APIKey for the sandbox, or your gateway\'s header.',
      'Store the key as an Edge secret: npx supabase secrets set SAP_API_KEY="…".',
    ],
    secretEnvDefault: 'SAP_API_KEY',
  },
  {
    id: 'x509',
    label: 'X.509 client certificate',
    short: 'Certificate',
    bestFor: 'Customers whose security policy forbids passwords for technical users.',
    caveat:
      'Needs custom TLS support in the Supabase Edge runtime (Deno.createHttpClient). Test Connection reports clearly if this runtime does not support it.',
    sapSteps: [
      'Issue a client certificate for SmartStock (from the customer CA) and import that CA in STRUST (SSL server standard).',
      'Profile: icm/HTTPS/verify_client = 1 so the ICM asks for client certificates; the Web Dispatcher must pass them through.',
      'CERTRULE (or EXTID_DN): map the certificate subject to the technical user.',
    ],
    appSteps: [
      'Connection method: X.509. Store the PEM certificate and private key as Edge secrets, e.g. npx supabase secrets set --env-file sap-cert.env, with SAP_CLIENT_CERT and SAP_CLIENT_KEY in it.',
      'Enter the two secret names in the form.',
    ],
  },
];

export const SAP_METHOD_BY_ID: Record<SapAuthMethod, SapMethodInfo> = Object.fromEntries(
  SAP_METHODS.map((m) => [m.id, m]),
) as Record<SapAuthMethod, SapMethodInfo>;

export interface SapServiceInfo {
  service: string;
  purpose: string;
  access: 'Read' | 'Read + create requisition' | 'Read (write only if enabled)';
  required: boolean;
  /** Typical S/4HANA Cloud communication scenario; check the ID in your release. */
  cloudScenario?: string;
}

export const SAP_SERVICES: SapServiceInfo[] = [
  { service: 'API_PRODUCT_SRV', purpose: 'Products, descriptions, units, EAN, prices', access: 'Read', required: true, cloudScenario: 'SAP_COM_0009' },
  { service: 'API_BUSINESS_PARTNER', purpose: 'Suppliers', access: 'Read', required: true, cloudScenario: 'SAP_COM_0008' },
  { service: 'API_MATERIAL_STOCK_SRV', purpose: 'Stock per plant, opening stock, SAP comparison, batch stock', access: 'Read', required: true, cloudScenario: 'SAP_COM_0164' },
  { service: 'API_MATERIAL_DOCUMENT_SRV', purpose: 'Goods receipts (and posting status checks)', access: 'Read (write only if enabled)', required: true, cloudScenario: 'SAP_COM_0108' },
  { service: 'API_PURCHASEREQ_PROCESS_SRV', purpose: 'Purchase requisitions (purchasing level 2)', access: 'Read + create requisition', required: true, cloudScenario: 'SAP_COM_0102' },
  { service: 'API_PURCHASEORDER_PROCESS_SRV', purpose: 'Open purchase orders and inbound quantities', access: 'Read (write only if enabled)', required: true, cloudScenario: 'SAP_COM_0053' },
  { service: 'API_BATCH_SRV', purpose: 'Batch expiry dates (FEFO / expiry lists)', access: 'Read', required: false },
  { service: 'API_INFORECORD_PROCESS_SRV', purpose: 'Minimum order quantity, rounding, contract price', access: 'Read', required: false },
  { service: 'API_PHYSICAL_INVENTORY_DOC_SRV', purpose: 'Count differences (dormant: off by policy)', access: 'Read (write only if enabled)', required: false },
];

/** Every way SmartStock exchanges data with SAP, and where it is started. */
export interface SapIntegrationInfo {
  name: string;
  fn: string;
  direction: 'SAP → SmartStock' | 'SmartStock → SAP' | 'Check only';
  what: string;
  trigger: string;
  writesToSap: boolean;
}

export const SAP_INTEGRATIONS: SapIntegrationInfo[] = [
  { name: 'Connection test (preflight)', fn: 'erp-preflight', direction: 'Check only', what: 'Reads each service\'s $metadata and a sample, checks write tokens, proposes field maps. Never writes.', trigger: 'Test Connection button; Onboard SAP wizard', writesToSap: false },
  { name: 'Master data sync', fn: 'erp-master-sync', direction: 'SAP → SmartStock', what: 'Products, suppliers and a stock baseline per plant.', trigger: 'Every 30 min once schedules are on; "Run" in this guide', writesToSap: false },
  { name: 'Opening stock', fn: 'erp-opening-stock', direction: 'SAP → SmartStock', what: 'Sets each item\'s starting stock from SAP once per store. Preview first.', trigger: 'Admin → Stores', writesToSap: false },
  { name: 'Batch stock & expiry', fn: 'erp-batch-stock-sync', direction: 'SAP → SmartStock', what: 'Batches per plant and their expiry dates.', trigger: '"Run" in this guide', writesToSap: false },
  { name: 'Goods receipts', fn: 'erp-goods-receipt', direction: 'SAP → SmartStock', what: 'Goods receipts and open purchase orders, matched to SmartStock orders.', trigger: 'Hourly once schedules are on; "Run" in this guide', writesToSap: false },
  { name: 'SAP stock comparison', fn: 'erp-reconciliation', direction: 'SAP → SmartStock', what: 'Compares SAP stock with SmartStock per item and opens a case for each difference.', trigger: 'Nightly; Admin → Reconciliation', writesToSap: false },
  { name: 'Requisition batch', fn: 'erp-batch-execute', direction: 'SmartStock → SAP', what: 'Creates approved recommendations as SAP purchase requisitions.', trigger: 'Procurement, level 2 only; dry run first', writesToSap: true },
  { name: 'Urgent requisition', fn: 'erp-emergency-po', direction: 'SmartStock → SAP', what: 'Creates one urgent purchase requisition immediately.', trigger: 'Procurement, level 2 only', writesToSap: true },
  { name: 'Posting worker', fn: 'posting-worker', direction: 'SmartStock → SAP', what: 'Sends queued SAP work and confirms unknown outcomes with SAP before closing them.', trigger: 'Background worker', writesToSap: true },
];

export const NOT_WRITTEN_TO_SAP = [
  'Purchase orders (buyers convert requisitions in SAP)',
  'Goods movements: damage, scrap, receipts, transfers',
  'Stock corrections from floor counts',
  'Stock transport orders (not implemented)',
];

export const SAP_AUTHORIZATIONS: Array<{ capability: string; objects: string }> = [
  { capability: 'Call the OData services', objects: 'S_SERVICE (one entry per service), Gateway routing authorizations' },
  { capability: 'Read material master', objects: 'M_MATE_MAR, M_MATE_WRK' },
  { capability: 'Read stock and batches', objects: 'M_MSEG_WMB display / plant-level stock display objects for your release' },
  { capability: 'Read suppliers', objects: 'Business partner display (B_BUPA_GRP, B_BUPA_RLT)' },
  { capability: 'Read purchase orders and goods receipts', objects: 'M_BEST_WRK, M_BEST_EKO, M_BEST_EKG (display)' },
  { capability: 'Create purchase requisitions (level 2)', objects: 'M_BANF_WRK, M_BANF_EKG, M_BANF_EKO, M_BANF_BSA (create)' },
];

export const SAP_MASTER_DATA_CHECKLIST: string[] = [
  'A company code, purchasing organisation and purchasing group SmartStock may use.',
  'One plant per test store, with a storage location (usually 0001).',
  'A handful of materials extended to that plant, with stock on hand.',
  'One supplier that can be ordered from, ideally with a purchasing info record and price.',
  'Optional: one batch-managed material with a shelf-life expiry date.',
  'An open MM posting period (MMPV) and number ranges for purchase requisitions.',
  'No release strategy that blocks test requisitions, or someone who can release them.',
];
