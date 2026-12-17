IF OBJECT_ID(N'dbo.partners', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.partners (
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name NVARCHAR(100) NOT NULL,
    format VARCHAR(10) NOT NULL CHECK (format IN ('cxml', 'x12', 'edifact')),
    buyer_id NVARCHAR(100) NOT NULL,
    buyer_qualifier NVARCHAR(10) NOT NULL CONSTRAINT df_partners_buyer_qualifier DEFAULT 'ZZ',
    supplier_id NVARCHAR(100) NOT NULL,
    supplier_qualifier NVARCHAR(10) NOT NULL CONSTRAINT df_partners_supplier_qualifier DEFAULT 'ZZ',
    shared_secret NVARCHAR(100) NULL,
    callback_url NVARCHAR(500) NULL,
    callback_auth NVARCHAR(500) NULL,
    response_mode VARCHAR(5) NOT NULL CONSTRAINT df_partners_response_mode DEFAULT 'sync' CHECK (response_mode IN ('sync', 'async')),
    default_scenario NVARCHAR(30) NOT NULL CONSTRAINT df_partners_scenario DEFAULT 'accept',
    default_delay_ms INT NOT NULL CONSTRAINT df_partners_delay DEFAULT 0,
    is_active BIT NOT NULL CONSTRAINT df_partners_active DEFAULT 1,
    as2_id NVARCHAR(255) NULL,
    as2_url NVARCHAR(500) NULL,
    as2_certificate_path NVARCHAR(1000) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT df_partners_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT uq_partner UNIQUE (format, buyer_id)
  );
END;

IF OBJECT_ID(N'dbo.inbound_messages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.inbound_messages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    partner_id INT NULL,
    format NVARCHAR(10) NOT NULL,
    headers NVARCHAR(MAX) NULL,
    raw_payload NVARCHAR(MAX) NOT NULL,
    scenario NVARCHAR(30) NULL,
    http_status INT NULL,
    response_payload NVARCHAR(MAX) NULL,
    error NVARCHAR(MAX) NULL,
    as2_from NVARCHAR(255) NULL,
    as2_message_id NVARCHAR(255) NULL,
    received_at DATETIME2 NOT NULL CONSTRAINT df_inbound_received DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX ix_inbound_partner ON dbo.inbound_messages(partner_id);
  CREATE UNIQUE INDEX uq_inbound_as2_message ON dbo.inbound_messages(as2_from, as2_message_id)
    WHERE as2_from IS NOT NULL AND as2_message_id IS NOT NULL;
END;

IF OBJECT_ID(N'dbo.purchase_orders', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.purchase_orders (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    partner_id INT NOT NULL,
    po_number NVARCHAR(100) NOT NULL,
    order_date DATE NULL,
    currency CHAR(3) NOT NULL CONSTRAINT df_po_currency DEFAULT 'USD',
    status NVARCHAR(10) NOT NULL CONSTRAINT df_po_status DEFAULT 'received' CHECK (status IN ('received', 'accepted', 'rejected', 'changed')),
    scenario NVARCHAR(30) NULL,
    inbound_message_id BIGINT NULL,
    model NVARCHAR(MAX) NULL,
    result NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT df_po_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT uq_po UNIQUE (partner_id, po_number),
    CONSTRAINT fk_po_partner FOREIGN KEY (partner_id) REFERENCES dbo.partners(id)
  );
END;

IF OBJECT_ID(N'dbo.po_lines', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.po_lines (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    po_id BIGINT NOT NULL,
    line_no INT NOT NULL,
    sku NVARCHAR(100) NULL,
    description NVARCHAR(255) NULL,
    qty DECIMAL(14,3) NOT NULL CONSTRAINT df_line_qty DEFAULT 0,
    uom NVARCHAR(10) NULL,
    unit_price DECIMAL(14,4) NOT NULL CONSTRAINT df_line_unit_price DEFAULT 0,
    resp_status NVARCHAR(20) NULL,
    resp_qty DECIMAL(14,3) NULL,
    resp_price DECIMAL(14,4) NULL,
    CONSTRAINT fk_line_po FOREIGN KEY (po_id) REFERENCES dbo.purchase_orders(id) ON DELETE CASCADE
  );
END;

IF OBJECT_ID(N'dbo.outbound_messages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.outbound_messages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    po_id BIGINT NULL,
    partner_id INT NOT NULL,
    format NVARCHAR(10) NOT NULL,
    kind NVARCHAR(20) NOT NULL,
    raw_payload NVARCHAR(MAX) NOT NULL,
    target_url NVARCHAR(500) NULL,
    transport NVARCHAR(10) NOT NULL CONSTRAINT df_outbound_transport DEFAULT 'http' CHECK (transport IN ('http', 'as2', 'sftp')),
    status NVARCHAR(10) NOT NULL CONSTRAINT df_outbound_status DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    http_status INT NULL,
    attempts INT NOT NULL CONSTRAINT df_outbound_attempts DEFAULT 0,
    last_error NVARCHAR(500) NULL,
    scheduled_for DATETIME2 NULL,
    sent_at DATETIME2 NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT df_outbound_created DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX ix_outbound_status ON dbo.outbound_messages(status);
END;

IF OBJECT_ID(N'dbo.scenarios', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.scenarios (
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    partner_id INT NULL,
    match_type NVARCHAR(10) NOT NULL CHECK (match_type IN ('po_prefix', 'sku')),
    match_value NVARCHAR(100) NOT NULL,
    scenario NVARCHAR(30) NOT NULL,
    delay_ms INT NOT NULL CONSTRAINT df_scenario_delay DEFAULT 0,
    priority INT NOT NULL CONSTRAINT df_scenario_priority DEFAULT 0,
    is_active BIT NOT NULL CONSTRAINT df_scenario_active DEFAULT 1
  );
END;

IF OBJECT_ID(N'dbo.counters', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.counters (
    name NVARCHAR(50) NOT NULL PRIMARY KEY,
    value BIGINT NOT NULL
  );
END;

IF OBJECT_ID(N'dbo.catalog_items', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.catalog_items (
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    sku NVARCHAR(100) NOT NULL,
    supplier_part_id NVARCHAR(100) NOT NULL,
    buyer_part_id NVARCHAR(100) NULL,
    description NVARCHAR(255) NOT NULL,
    unit_of_measure NVARCHAR(10) NOT NULL CONSTRAINT df_catalog_uom DEFAULT 'EA',
    unit_price DECIMAL(14,4) NOT NULL CHECK (unit_price >= 0),
    currency CHAR(3) NOT NULL CONSTRAINT df_catalog_currency DEFAULT 'USD',
    is_active BIT NOT NULL CONSTRAINT df_catalog_active DEFAULT 1,
    created_at DATETIME2 NOT NULL CONSTRAINT df_catalog_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT uq_catalog_sku UNIQUE (sku)
  );
END;

IF NOT EXISTS (SELECT 1 FROM dbo.catalog_items WHERE sku = N'MOCK-WIDGET-A')
  INSERT INTO dbo.catalog_items (sku, supplier_part_id, buyer_part_id, description, unit_of_measure, unit_price, currency)
  VALUES (N'MOCK-WIDGET-A', N'MOCK-WIDGET-A', N'BUYER-WIDGET-A', N'Mock Widget A', N'EA', 12.50, 'USD');
IF NOT EXISTS (SELECT 1 FROM dbo.catalog_items WHERE sku = N'MOCK-WIDGET-B')
  INSERT INTO dbo.catalog_items (sku, supplier_part_id, buyer_part_id, description, unit_of_measure, unit_price, currency)
  VALUES (N'MOCK-WIDGET-B', N'MOCK-WIDGET-B', N'BUYER-WIDGET-B', N'Mock Widget B', N'EA', 24.00, 'USD');
IF NOT EXISTS (SELECT 1 FROM dbo.catalog_items WHERE sku = N'MOCK-SERVICE')
  INSERT INTO dbo.catalog_items (sku, supplier_part_id, buyer_part_id, description, unit_of_measure, unit_price, currency)
  VALUES (N'MOCK-SERVICE', N'MOCK-SERVICE', N'BUYER-SERVICE', N'Mock Service Line', N'EA', 50.00, 'USD');

IF OBJECT_ID(N'dbo.punchout_sessions', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.punchout_sessions (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    partner_id INT NOT NULL,
    protocol VARCHAR(10) NOT NULL CHECK (protocol IN ('cxml', 'oci')),
    buyer_cookie NVARCHAR(255) NULL,
    return_url NVARCHAR(2000) NOT NULL,
    expires_at DATETIME2 NOT NULL,
    used_at DATETIME2 NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT df_punchout_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT fk_punchout_partner FOREIGN KEY (partner_id) REFERENCES dbo.partners(id) ON DELETE CASCADE
  );
  CREATE INDEX ix_punchout_expiry ON dbo.punchout_sessions(expires_at);
END;
