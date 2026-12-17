// DB-free sanity test of parsers, builders and scenario logic.  Run: npm test   (add -- -v to print documents)
import fs from 'fs';
import http from 'http';
import path from 'path';
import assert from 'assert';
import { XMLParser } from 'fast-xml-parser';
import config from '../src/config';
import formats from '../src/formats';
import { tokenize } from '../src/formats/edifact';
import { detectFormat } from '../src/detect';
import { applyScenario, SCENARIOS } from '../src/services/scenarioService';
import { buildAsn, buildInvoice, confirmedOrder } from '../src/services/fulfillmentDocumentService';
import { buildOciFormFields, buildPunchoutOrderMessage, renderCatalog, renderFormPost } from '../src/services/catalogService';
import { postOutbound, validateOutboundUrl } from '../src/security/outboundUrl';
import type { Controls, FormatName } from '../src/types';

const read = (f: string): string => fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8');
const files: Record<FormatName, string> = { cxml: 'order.cxml.xml', x12: 'order.x12.edi', edifact: 'order.edifact.edi' };
const ctrl: Controls = { isa: 7, gs: 7, ref: 7, st: '0001' };
const show = process.argv.includes('-v');
const cxmlOrder = formats.cxml.parse(read(files.cxml));

for (const fmt of Object.keys(files) as FormatName[]) {
  const raw = read(files[fmt]);
  assert.strictEqual(detectFormat(raw), fmt, `detect ${fmt}`);
  const po = formats[fmt].parse(raw);
  assert.ok(po.poNumber.startsWith('PO-100'), 'po number');
  assert.strictEqual(po.lines.length, 2, 'two lines');
  assert.strictEqual(po.lines[0].qty, 10);
  assert.strictEqual(po.lines[0].sku, 'SKU-A');
  assert.strictEqual(po.lines[0].unitPrice, 12.5);
  assert.strictEqual(po.buyerId, 'BUYER123');
  assert.strictEqual(po.supplierId, 'SUPPLIER456');
  if (fmt !== 'cxml') assert.strictEqual(po.lines[1].description, 'Widget B');

  const ack = formats[fmt].buildAck(po, {}, ctrl);
  assert.ok(ack.length > 50);
  if (show) console.log(`\n===== ${fmt} ACK =====\n${ack}`);

  for (const name of SCENARIOS) {
    const doc = formats[fmt].buildResponse(po, {}, applyScenario(name, po), ctrl);
    assert.ok(doc.length > 100, `${fmt}/${name}`);
    if (show && (name === 'accept' || name === 'mixed')) console.log(`\n===== ${fmt} RESPONSE (${name}) =====\n${doc}`);
  }
  assert.strictEqual(applyScenario('accept', po).header, 'accept');
  assert.strictEqual(applyScenario('reject', po).header, 'reject');
  assert.strictEqual(applyScenario('mixed', po).header, 'detail');
  assert.strictEqual(applyScenario('partial', po).lines[0].qty, 5);
  assert.strictEqual(applyScenario('price', po).lines[0].price, 13.75);
}

// X12 structural checks
{
  const po = formats.x12.parse(read(files.x12));
  const doc = formats.x12.buildResponse(po, {}, applyScenario('accept', po), ctrl);
  assert.strictEqual(doc.split('~')[0].length, 105, 'ISA fixed width');
  assert.ok(doc.includes('ISA*00*          *00*          *ZZ*SUPPLIER456    *ZZ*BUYER123       *'), 'sender/receiver swapped');
  assert.ok(doc.includes('BAK*00*AD*PO-1002*20261203~'));
  assert.ok(doc.includes('ACK*IA*10*EA~'));
  const st = doc.split('~').map((s) => s.trim()).filter(Boolean);
  const seIdx = st.findIndex((s) => s.startsWith('SE*'));
  const stIdx = st.findIndex((s) => s.startsWith('ST*'));
  assert.strictEqual(Number(st[seIdx].split('*')[1]), seIdx - stIdx + 1, 'SE01 count');
}

// EDIFACT escape handling + UNT count
{
  const tricky = read(files.edifact).replace('Widget A', "Widget ?+ A?: 10?'s");
  const po = formats.edifact.parse(tricky);
  assert.strictEqual(po.lines[0].description, "Widget + A: 10's");
  const doc = formats.edifact.buildResponse(po, {}, applyScenario('accept', po), ctrl);
  const segs = tokenize(doc);
  const unh = segs.findIndex((s) => s[0][0] === 'UNH');
  const unt = segs.findIndex((s) => s[0][0] === 'UNT');
  assert.strictEqual(Number(segs[unt][1][0]), unt - unh + 1, 'UNT count');
  assert.ok(doc.includes("BGM+231+ACK7+29'"));
}

// error paths
assert.throws(() => formats.x12.parse('ISA*short'), /106|ISA/);
assert.throws(() => formats.cxml.parse('<foo/>'), /cXML/);
assert.throws(() => formats.edifact.parse("UNB+UNOC:3+A+B+1:1+1'UNH+1+INVOIC:D:96A:UN'"), /ORDERS/);
assert.strictEqual(detectFormat('hello'), null);

async function testCxmlFulfillmentDocuments(): Promise<void> {
  const order = {
    ...cxmlOrder,
    lines: cxmlOrder.lines.map((line, index) => index === 0
      ? { ...line, description: 'Widget A & <B>' }
      : line)
  };
  const invoice = await buildInvoice(order, '1.2.050', 5);
  const asn = await buildAsn(order, '1.2.050', 6);
  const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const parsedInvoice = xmlParser.parse(invoice.replace(/<!DOCTYPE[^>]*>/i, ''));
  const parsedAsn = xmlParser.parse(asn.replace(/<!DOCTYPE[^>]*>/i, ''));
  assert.ok(parsedInvoice.cXML.Request.InvoiceDetailRequest);
  assert.ok(parsedAsn.cXML.Request.ShipNoticeRequest);
  assert.ok(invoice.includes(`<InvoiceDetailRequestHeader invoiceID="INV-${order.poNumber}-5"`));
  assert.ok(invoice.includes('<InvoiceDetailSummary>'));
  assert.ok(invoice.includes('Widget A &amp; &lt;B&gt;'));
  assert.ok(asn.includes(`<ShipNoticeRequestHeader shipmentID="ASN-${order.poNumber}-6"`));
  assert.ok(asn.includes('<ShipNoticeItem shipNoticeLineNumber='));
  assert.ok(asn.includes('Widget A &amp; &lt;B&gt;'));
  const confirmed = confirmedOrder(cxmlOrder, applyScenario('partial', cxmlOrder));
  assert.ok(confirmed.lines.every((line) => line.qty < cxmlOrder.lines.find((original) => original.lineNo === line.lineNo)!.qty));
  assert.strictEqual(confirmedOrder(cxmlOrder, applyScenario('price', cxmlOrder)).lines[0].unitPrice, 13.75);
  assert.throws(() => confirmedOrder(cxmlOrder, applyScenario('backorder', cxmlOrder)), /no confirmed quantities/);
}

function testCatalogDocuments(): void {
  const item = {
    id: 7,
    sku: 'CAT-7',
    supplier_part_id: 'SUP-7',
    buyer_part_id: 'BUY-7',
    description: 'Part & <component>',
    unit_of_measure: 'EA',
    unit_price: 12.5,
    currency: 'USD',
    is_active: true
  };
  const partner = {
    id: 1,
    buyer_id: 'BUYER',
    buyer_qualifier: 'NetworkID',
    supplier_id: 'SUPPLIER',
    supplier_qualifier: 'NetworkID',
    shared_secret: 'not-returned',
    is_active: true
  };
  const punchout = buildPunchoutOrderMessage(partner, 'cookie<&', [{ item, quantity: 2 }]);
  const parsedPunchout = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' }).parse(punchout);
  assert.ok(parsedPunchout.cXML.Message.PunchOutOrderMessage);
  assert.ok(punchout.includes('<PunchOutOrderMessage>'));
  assert.ok(punchout.includes('<BuyerCookie>cookie&lt;&amp;</BuyerCookie>'));
  assert.ok(punchout.includes('<Money currency="USD">25.00</Money>'));
  assert.ok(punchout.includes('Part &amp; &lt;component&gt;'));

  const oci = Object.fromEntries(buildOciFormFields([{ item, quantity: 2 }]));
  assert.strictEqual(oci['NEW_ITEM-MATNR[1]'], 'SUP-7');
  assert.strictEqual(oci['NEW_ITEM-QUANTITY[1]'], '2');
  assert.strictEqual(oci['NEW_ITEM-PRICE[1]'], '12.50');
  assert.strictEqual(oci['~OkCode'], 'ADDI');

  const page = renderCatalog([item], '/oci/cart/session', 'Catalog');
  assert.ok(page.includes('Part &amp; &lt;component&gt;'));
  assert.ok(!page.includes('Part & <component>'));
  const formPost = renderFormPost('https://buyer.example.test/return', [['cXML-urlencoded', punchout]], 'Return cart');
  assert.ok(formPost.includes('name="cXML-urlencoded"'));
  assert.ok(formPost.includes('action="https://buyer.example.test/return"'));
}

async function testOutboundDestinationValidation(): Promise<void> {
  await assert.rejects(() => validateOutboundUrl('file:///etc/passwd'), /HTTP\(S\)/);
  await assert.rejects(() => validateOutboundUrl('https://user:password@example.test/callback'), /without credentials/);
  await assert.rejects(() => validateOutboundUrl('http://example.test/callback'), /HTTPS/);
  await assert.rejects(() => validateOutboundUrl('https://169.254.169.254/latest/meta-data'), /restricted network address/);

  const server = http.createServer((request, response) => {
    response.statusCode = 202;
    response.setHeader('Content-Type', 'text/plain');
    request.pipe(response);
  });
  const previousAllowLocal = config.allowLocalHttpCallbacks;
  config.allowLocalHttpCallbacks = true;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const target = await validateOutboundUrl(`http://127.0.0.1:${address.port}/callback`);
    const response = await postOutbound(target, { 'Content-Type': 'text/plain' }, 'test payload');
    assert.strictEqual(response.status, 202);
    assert.strictEqual(response.contentType, 'text/plain');
    assert.strictEqual(response.body.toString(), 'test payload');
  } finally {
    config.allowLocalHttpCallbacks = previousAllowLocal;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

testCxmlFulfillmentDocuments()
  .then(() => testCatalogDocuments())
  .then(testOutboundDestinationValidation)
  .then(() => console.log('All tests passed'))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
