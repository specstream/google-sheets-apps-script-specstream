// Runs Code.gs in Node with small stand-ins for the Apps Script services it uses
// (UrlFetchApp through curl, so calls are real HTTP; CacheService; PropertiesService; Utilities;
// SpreadsheetApp for the menu import). Against a local stub of the API's reply shapes, nulls
// included, then live on the no key routes.
//   node --check < Code.gs && node tests/run.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Worker } = require('worker_threads');
const crypto = require('crypto');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');

// Arrays made inside the vm context have that context's prototypes, so compare their JSON.
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
const calls = [];
function fetchSync(url, options) {
  const args = ['-s', '-o', '-', '-w', '\n%{http_code}', '-X', options.method.toUpperCase()];
  for (const [k, v] of Object.entries(options.headers || {})) args.push('-H', `${k}: ${v}`);
  if (options.payload) args.push('-H', `Content-Type: ${options.contentType}`, '--data-binary', options.payload);
  args.push(url);
  calls.push(url);
  const out = execFileSync('curl', args, { encoding: 'utf8' });
  const cut = out.lastIndexOf('\n');
  const body = out.slice(0, cut);
  const code = Number(out.slice(cut + 1));
  return { getResponseCode: () => code, getContentText: () => body };
}

function load(base) {
  const props = {};
  const cache = {};
  const sheets = {};
  const sandbox = {
    UrlFetchApp: { fetch: fetchSync },
    CacheService: { getScriptCache: () => ({ get: (k) => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
    PropertiesService: {
      getUserProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; } }),
      getScriptProperties: () => ({ getProperty: () => null }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (alg, s) => [...crypto.createHash(alg).update(s).digest()],
      base64EncodeWebSafe: (bytes) => Buffer.from(bytes).toString('base64url'),
    },
    SpreadsheetApp: {
      getUi: () => ({
        ButtonSet: { OK_CANCEL: 1 }, Button: { OK: 'ok' },
        prompt: () => ({ getSelectedButton: () => 'ok', getResponseText: () => sandbox.__answer }),
        alert: (m) => { sandbox.__alert = m; },
      }),
      getActiveSpreadsheet: () => ({
        getSheetByName: (n) => sheets[n] || null,
        insertSheet: (n) => {
          const sheet = { name: n, cells: null, format: null, clear() {}, setFrozenRows() {},
            getRange: (r, c, h, w) => ({ setNumberFormat: (f) => { sheet.format = f; }, setValues: (v) => { if (h > 1) sheet.cells = v; }, setFontWeight() {} }) };
          sheets[n] = sheet;
          return sheet;
        },
        setActiveSheet() {},
      }),
    },
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8').replace("var SPECSTREAM_API = 'https://api.specstream.ai';", `var SPECSTREAM_API = '${base}';`);
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { gs: sandbox, props, sheets };
}

// The stub runs in a worker thread: curl is called synchronously, as UrlFetchApp is, and would
// otherwise block the event loop the stub answers on.
const STUB = `
const http = require('http');
const { parentPort } = require('worker_threads');
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (s, d) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (req.url.startsWith('/v1/data/lists/sample')) return send(200, { title: 'Stub', total_rows: 2, columns: ['Name', 'ZIP'], rows: [{ Name: 'A', ZIP: '02139' }, { Name: null, ZIP: null }] });
    if (req.headers.authorization !== 'Bearer test_key') return send(402, { error: 'PAYMENT-SIGNATURE header is required' });
    if (req.url.startsWith('/v1/web-search')) {
      return send(200, { data: { request_id: 'r', query: 'q', took_ms: 700, price_usd: 0.001, answer: null,
        sources: [{ url: 'https://example.org/a', title: 'A', snippet: 's', published: null }] } });
    }
    send(200, { data: { request_id: 'r', took_ms: 900, price_usd: 0.0008, results: [{ url: 'https://example.org/a', status: 'ok', title: null, text: 'x'.repeat(60000), published: null }] } });
  });
});

stub.listen(0, '127.0.0.1', () => parentPort.postMessage(stub.address().port));
`;
const worker = new Worker(STUB, { eval: true });
worker.on('message', (port) => {

  try {
    const base = `http://127.0.0.1:${port}`;
    const { gs, props, sheets } = load(base);

    assert.throws(() => gs.SPECSTREAM_SEARCH('x'), /Set your key/);
    props.SPECSTREAM_API_KEY = 'test_key';
    same(gs.SPECSTREAM_SEARCH('eu ai act', 3), [['Title', 'URL', 'Snippet', 'Published'], ['A', 'https://example.org/a', 's', '']]);
    assert.match(calls.at(-1), /num=3&speed=fast/);
    const before = calls.length;
    gs.SPECSTREAM_SEARCH('eu ai act', 3);
    assert.equal(calls.length, before, 'a recalculation reuses the cached reply');
    same(gs.SPECSTREAM_ANSWER('who'), [['No direct answer; top result', 'https://example.org/a']]);
    assert.equal(gs.SPECSTREAM_EXTRACT('https://example.org/a').length, 50000);
    assert.equal(gs.SPECSTREAM_EXTRACT('nope'), 'Give a full URL starting with http:// or https://.');

    gs.__answer = 'stub/list';
    gs.specstreamImportSample();
    const sheet = sheets['SpecStream stub/list'];
    assert.equal(sheet.format, '@');
    same(sheet.cells, [['Name', 'ZIP'], ['A', '02139'], ['', '']]);
    console.log('stub: 8 checks passed');

    const live = load('https://api.specstream.ai').gs;
    const lists = live.SPECSTREAM_LISTS('crowdfunding safe');
    same(lists[0], ['Page', 'Title', 'Rows', 'Price (USD)']);
    assert.ok(lists.some((r) => r[0] === '/data/crowdfunding/security/safe'));
    console.log(`live lists: ${lists.length - 1} lists, first ${lists[1][0]} with ${lists[1][2]} rows`);
    if (process.argv.includes('--live-sample')) {
      const rows = live.SPECSTREAM_SAMPLE('/data/business-registrations/texas');
      assert.equal(rows.length, 11);
      const col = (name) => rows[1][rows[0].indexOf(name)];
      console.log(`live sample: ${rows[0].length} columns, newest ${col('Registered')} ${col('Business name')}, entity number ${col('Entity number')}`);
    }
  } finally {
    worker.terminate();
  }
});
