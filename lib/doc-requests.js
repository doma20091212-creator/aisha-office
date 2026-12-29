'use strict';
// Requests for missing documents sent to taxpayers on WhatsApp: what was asked, and each message staff confirmed sending.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS doc_requests (
    id SERIAL PRIMARY KEY,
    client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS doc_requests_client ON doc_requests(client_id);
  CREATE TABLE IF NOT EXISTS doc_request_items (
    request_id INTEGER NOT NULL REFERENCES doc_requests(id) ON DELETE CASCADE,
    doc_key TEXT NOT NULL,
    label TEXT NOT NULL,
    year INTEGER,
    PRIMARY KEY (request_id, doc_key)
  );
  CREATE TABLE IF NOT EXISTS doc_request_log (
    id SERIAL PRIMARY KEY,
    request_id INTEGER NOT NULL REFERENCES doc_requests(id) ON DELETE CASCADE,
    items INTEGER NOT NULL,
    sent_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS doc_request_log_request ON doc_request_log(request_id);
`;
module.exports = { SCHEMA };
