CREATE TABLE IF NOT EXISTS platform_records (
  tenant_id uuid NOT NULL,
  kind text NOT NULL,
  id text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, kind, id)
);
ALTER TABLE platform_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON platform_records
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Routing metadata only. Never expose these tables through a tenant API.
CREATE TABLE IF NOT EXISTS platform_directory (
  tenant_id uuid PRIMARY KEY, name text NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_memberships (
  tenant_id uuid NOT NULL REFERENCES platform_directory(tenant_id),
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','administrator','analyst','viewer','billing')),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE IF NOT EXISTS platform_installations (
  principal_arn text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES platform_directory(tenant_id),
  installation_id uuid NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_customers (
  customer_id text PRIMARY KEY,
  tenant_id uuid UNIQUE NOT NULL REFERENCES platform_directory(tenant_id),
  reconciled_at timestamptz NOT NULL DEFAULT '1970-01-01'
);
CREATE TABLE IF NOT EXISTS platform_webhooks (id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());
