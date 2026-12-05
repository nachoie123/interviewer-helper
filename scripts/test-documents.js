// node scripts/test-documents.js: documents for the call are read, kept whole when short, and cut to the
// passages that match the question when long (Spanish question, English document included).
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-docs-'));
const load = Module._load;
Module._load = function (req, ...a) { return req === 'electron' ? { app: { getPath: () => tmp } } : load.call(this, req, ...a); };
const docs = require('../src/services/documents.service');

(async () => {
  fs.writeFileSync(`${tmp}/job.txt`, 'Summer Analyst at Northwind Capital. Latest deal: Medilink, 11x EBITDA.');
  execFileSync('textutil', ['-convert', 'docx', `${tmp}/job.txt`, '-output', `${tmp}/job.docx`]);
  const r = await docs.addFiles([`${tmp}/job.docx`, `${tmp}/photo.heic`]);
  assert.deepStrictEqual(r.added, ['job.docx']);
  assert.strictEqual(r.errors.length, 1);
  assert(/Medilink/.test(docs.promptBlock('anything')), 'short doc goes in whole');

  const filler = Array.from({ length: 150 }, (_, i) => `Paragraph ${i} on generic retail trends and consumer habits.`).join('\n');
  docs.addText(`${filler}\nThe Lisbon flagship lease costs 85k EUR per year.\n${filler}`);
  const block = docs.promptBlock('¿Cuánto cuesta al año el local de Lisboa?');
  assert(/Lisbon flagship lease costs 85k/.test(block), 'long doc: the matching passage is picked');
  assert(/Medilink/.test(block), 'long doc: short ones stay whole');
  assert(block.length < 11500, `long doc: stays small (${block.length} chars)`);

  docs.remove('Note 1');
  docs.remove('job.docx');
  assert.strictEqual(docs.promptBlock('x'), '');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('documents: OK');
})().catch((e) => { console.error(e); process.exit(1); });
