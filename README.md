# Supplier Mock Server

A Node.js/TypeScript supplier simulator for purchase orders in cXML, X12 850, and EDIFACT ORDERS. It generates PO responses, cXML invoices and ASNs, and offers cXML PunchOut and SAP OCI catalog sessions. HTTP, AS2, and SFTP transports are supported, with state stored in Microsoft SQL Server.

## Requirements

- Node.js 24+
- Microsoft SQL Server 2017+ and a login allowed to create the configured database on first initialization
- OpenSSL 3.x on `PATH` when AS2 is enabled (`OPENSSL_BIN` can point to the executable)
- An SFTP endpoint with a pinned host-key fingerprint when SFTP is enabled

## Quick start

```powershell
npm install
Copy-Item .env.example .env
# Set DB_HOST, DB_USER and DB_PASSWORD for your SQL Server.
npm run db:init
npm run dev
```

The server listens on `http://localhost:3000`. Run the DB-independent parser and response tests with `npm test`; run `npm run typecheck` and `npm run build` before deployment. `npm run db:init` creates the database if needed and applies the idempotent SQL Server schema.

For production, set `NODE_ENV=production`, use a dedicated least-privilege SQL login, configure a strong `ADMIN_TOKEN`, and keep `DB_TRUST_SERVER_CERTIFICATE=false` with a trusted SQL Server certificate. Do not commit `.env`, private keys, or certificates.

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| POST | `/po` | Auto-detect cXML, X12 850, or EDIFACT ORDERS |
| POST | `/cxml`, `/edi/x12`, `/edi/edifact` | Receive a specific document format |
| POST | `/cxml/punchout` | Authenticate cXML PunchOutSetupRequest and return a catalog StartPage |
| GET/POST | `/punchout/catalog/:token`, `/punchout/cart/:token` | Browse the PunchOut catalog and return a PunchOutOrderMessage to the buyer |
| POST | `/oci/login` | Authenticate an SAP OCI login form and open the catalog |
| GET/POST | `/oci/catalog/:token`, `/oci/cart/:token` | Browse the OCI catalog and return OCI item fields to HOOK_URL |
| POST | `/as2` | Receive signed (and optionally encrypted) AS2 S/MIME messages; return a signed synchronous MDN |
| GET | `/health` | SQL Server connectivity |
| GET | `/docs` | Swagger UI |
| GET | `/openapi.json` | OpenAPI 3.0 document |
| GET/POST/PUT/DELETE | `/admin/partners` | Manage partner configuration |
| GET/POST/DELETE | `/admin/scenarios` | Manage scenario rules |
| GET | `/admin/messages`, `/admin/pos`, `/admin/pos/:id`, `/admin/outbound` | Inspect inbound, PO, and outbound records |
| POST | `/admin/pos/:id/resend`, `/admin/outbound/:id/resend` | Retry a response delivery |
| POST | `/admin/pos/:id/invoice`, `/admin/pos/:id/asn` | Generate and queue cXML InvoiceDetailRequest or ShipNoticeRequest |
| GET/POST | `/admin/catalog` | List or create catalog items |
| PUT/DELETE | `/admin/catalog/:id` | Update or remove a catalog item |

Set `ADMIN_TOKEN` to require `Authorization: Bearer <token>` or `X-Admin-Token` on admin routes. It is mandatory when `NODE_ENV=production`. Partner API responses omit shared secrets, callback authorization, and AS2 certificate paths. Outbound callback and AS2 URLs are restricted to HTTPS and public DNS addresses; only localhost HTTP is allowed in development by default.

## Transport configuration

### AS2

Set `AS2_ENABLED=true`, `AS2_LOCAL_ID`, `AS2_SIGNING_CERT_PATH`, and `AS2_PRIVATE_KEY_PATH`. The AS2 endpoint requires an active partner record with `as2_id` and `as2_certificate_path`; the configured partner certificate is pinned for inbound signature verification and outbound MDN verification. The AS2 sender ID must also match the buyer ID in the signed PO. Replayed AS2 message IDs are rejected. Outbound AS2 delivery also needs `as2_url`. AS2 messages are signed with SHA-256 and encrypted with AES-256; inbound signatures are verified before the PO is processed. Synchronous signed MDNs are used.

Example partner fields:

```json
{
  "as2_id": "BUYER-AS2-ID",
  "as2_url": "https://as2.example.test/receive",
  "as2_certificate_path": "C:\\certs\\buyer-as2.pem"
}
```

The certificate path is a server-side path, not certificate contents. Protect certificate/key files with OS permissions. Configure `OPENSSL_BIN` if OpenSSL is not available on `PATH`.

### SFTP

Set `SFTP_ENABLED=true`, `SFTP_HOST`, `SFTP_USERNAME`, and either `SFTP_PASSWORD` or `SFTP_PRIVATE_KEY_PATH` (plus `SFTP_PRIVATE_KEY_PASSPHRASE` for an encrypted key). `SFTP_HOST_KEY_SHA256` is required; it must be `SHA256:` followed by the base64 SHA-256 fingerprint of the SSH host key. The server polls `SFTP_INBOUND_DIRECTORY`, processes supported PO documents, writes replies to `SFTP_OUTBOUND_DIRECTORY`, and archives processed source files in `SFTP_ARCHIVE_DIRECTORY`. Files larger than 5 MiB are not processed. Set `SFTP_POLL_INTERVAL_MS` to tune polling.

SFTP is configured as a single server-level connection. If both AS2 and SFTP are enabled, partner AS2 configuration takes precedence for outbound delivery; otherwise outbound messages use SFTP. In the absence of either transport, the existing HTTP callback behavior is used.

## cXML PunchOut and SAP OCI catalog

Set `PUBLIC_BASE_URL` to the externally reachable HTTPS base URL in production; it is used in the cXML PunchOut `StartPage`. Local development defaults to `http://localhost:3000`. Add a cXML-format partner with `buyer_id`, supplier identifiers, and a strong `shared_secret`. Both catalog entry methods authenticate against those partner credentials. cXML PunchOut uses the `From` identity, `Sender` shared secret, `BuyerCookie`, and `BrowserFormPost/URL`; OCI uses `USERNAME`, `PASSWORD`, and `HOOK_URL` form fields. Return URLs must use HTTPS, except localhost HTTP when `ALLOW_LOCAL_HTTP_CALLBACKS=true`.

The SQL Server schema seeds a few mock catalog items. Manage them with the authenticated `/admin/catalog` endpoints. PunchOut and OCI sessions expire after 30 minutes and their opaque tokens are stored as SHA-256 hashes and consumed after one cart return. PunchOut returns `cXML-urlencoded` containing a `PunchOutOrderMessage`; OCI returns standard `NEW_ITEM-*` fields plus `~OkCode=ADDI`.

## Invoices and advance ship notices

For an accepted or changed cXML purchase order, call `POST /admin/pos/:id/invoice` or `POST /admin/pos/:id/asn`. The server creates a cXML `InvoiceDetailRequest` or `ShipNoticeRequest` and queues it using that partner's configured outbound transport. Configure a callback URL, AS2 destination, or SFTP delivery first. The response includes the outbound message ID; delivery attempts and status are available under `/admin/outbound`.

## HTTP responses and scenarios

- cXML: synchronous `<Response>` plus asynchronous `ConfirmationRequest`.
- X12/EDIFACT in `sync` mode: 855/ORDRSP returned directly.
- X12/EDIFACT in `async` mode: 997/CONTRL returned directly; 855/ORDRSP sent via the configured outbound transport.

Scenario selection order: `X-Mock-Scenario`, PO number prefix (`REJ-`, `PART-`, `PRICE-`, `BACK-`, `MIX-`, etc.), configured rules, then the partner default. `X-Mock-Delay-Ms` overrides the scenario delay.

## Project structure (MVC)

```text
src/
  models/        SQL Server repository and connection/transaction helpers
  services/      PO, catalog, fulfillment, scenario, outbound, AS2 and SFTP business logic
  controllers/   HTTP, catalog, fulfillment, AS2 and admin request handlers
  routes/        inbound and admin route registration
  formats/       cXML, X12 and EDIFACT parsers/builders
  app.ts         Express composition, health and Swagger endpoints
  server.ts      process startup and graceful shutdown
scripts/
  init-db.ts     SQL Server database/schema initialization
schema.sql       SQL Server DDL
openapi.json     OpenAPI contract
postman/         Postman collection
samples/         Example inbound documents
test/            DB-free format/scenario tests
```

## Postman and CodeQL

Import [`postman/supplier-mock.postman_collection.json`](./postman/supplier-mock.postman_collection.json) into Postman. Set `baseUrl` and `adminToken` collection variables. AS2 requires a real S/MIME fixture and configured certificates; SFTP is tested by placing a document in the configured remote inbound folder.

The GitHub Actions workflow at [`.github/workflows/codeql.yml`](./.github/workflows/codeql.yml) runs CodeQL security-extended analysis on pushes, pull requests, and a weekly schedule. Run `npm audit` locally as well. A CodeQL result is available after the workflow runs in GitHub; local typecheck/build/test alone do not claim a CodeQL pass.
