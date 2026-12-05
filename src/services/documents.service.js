// Documents the user adds for a call (job description, company one-pager, case, agenda, slides…).
// Each one is stored as plain text in <userData>/documents/<name>.txt and sent with every answer.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DIR = (() => {
  try { return path.join(require('electron').app.getPath('userData'), 'documents'); } catch (_) { return null; }
})();
// Groq free tier allows 8k tokens/min. Up to WHOLE_CHARS (~3k tokens) every doc goes in whole and
// byte-identical, so Groq caches it after the first answer. Past that, each answer gets the
// ~1.5k tokens of passages that best match the question (short docs stay whole).
const WHOLE_CHARS = 12000;
const PICK_CHARS = 6000;
const SHORT_CHARS = 4000; // short docs kept whole next to the excerpts
const CHUNK_CHARS = 700;

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (err, out) => (err ? reject(err) : resolve(out)));
});

// macOS reads these without extra libraries: PDFKit for PDF, textutil for Word/RTF/HTML/ODT.
const PDF_JXA = 'ObjC.import("PDFKit"); function run(a) { const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0])); return d.isNil() ? "" : d.string.js; }';
const TEXTUTIL = ['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.html', '.htm', '.webarchive'];
const PLAIN = ['.txt', '.md', '.markdown', '.csv', '.json', '.tsv'];
const EXTENSIONS = ['pdf', 'pptx', ...TEXTUTIL, ...PLAIN].map((e) => e.replace('.', ''));

async function extractText(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pdf') return run('osascript', ['-l', 'JavaScript', '-e', PDF_JXA, file]);
  if (TEXTUTIL.includes(ext)) return run('textutil', ['-convert', 'txt', '-stdout', file]);
  if (ext === '.pptx') {
    // A .pptx is a zip of slide XMLs; the visible text is in <a:t> tags.
    const slides = (await run('unzip', ['-Z1', file])).split('\n')
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
    const texts = [];
    for (const s of slides) {
      const xml = await run('unzip', ['-p', file, s]);
      texts.push(Array.from(xml.matchAll(/<a:t>([^<]*)<\/a:t>/g), (m) => m[1]).join(' '));
    }
    return texts.map((t, i) => `[Slide ${i + 1}] ${t}`).join('\n')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  }
  if (PLAIN.includes(ext)) return fs.readFileSync(file, 'utf8');
  throw new Error(`Can't read ${ext || 'this kind of'} files yet`);
}

const clean = (t) => String(t || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const safeName = (n) => n.replace(/[\/:\\]/g, '-').replace(/^\.+/, '').slice(0, 120) || 'Document';

let cache = null; // [{ name, text }]
function list() {
  if (cache) return cache;
  try {
    cache = fs.readdirSync(DIR).filter((f) => f.endsWith('.txt')).sort((a, b) => a.localeCompare(b))
      .map((f) => ({ name: f.slice(0, -4), text: fs.readFileSync(path.join(DIR, f), 'utf8') }));
  } catch (_) { cache = []; }
  return cache;
}

function save(name, text) {
  const body = clean(text);
  if (!body) throw new Error(`${name}: no text found (a scanned PDF? copy its text and drop that instead)`);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${safeName(name)}.txt`), body + '\n', 'utf8');
  cache = null;
}

/** Add files by path; returns { added: [names], errors: [messages] }. */
async function addFiles(paths) {
  const added = [];
  const errors = [];
  for (const p of paths) {
    const name = path.basename(p);
    try { save(name, await extractText(p)); added.push(name); } catch (e) { errors.push(`${name}: ${e.message.split('\n')[0]}`); }
  }
  return { added, errors };
}

/** Text dropped or pasted straight onto the panel. */
function addText(text) {
  const n = list().filter((d) => /^Note \d+$/.test(d.name)).length + 1;
  save(`Note ${n}`, text);
  return `Note ${n}`;
}

function remove(name) {
  try { fs.unlinkSync(path.join(DIR, `${safeName(name)}.txt`)); } catch (_) {}
  cache = null;
}

function summary() {
  return list().map((d) => ({ name: d.name, words: d.text.split(/\s+/).filter(Boolean).length }));
}

const words = (t) => new Set(t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .split(/[^a-z0-9]+/).filter((w) => w.length > 3 || /\d/.test(w)).map((w) => w.slice(0, 5)));
// ponytail: 5-letter word stems, so "Lisboa" finds "Lisbon" and plurals match; a Spanish question still
// misses an English passage with no shared name or number. Upgrade: embeddings if that bites.

/** Passages under PICK_CHARS: the ones sharing most words with the query, kept in reading order. */
function pick(docs, query) {
  const chunks = [];
  docs.forEach((d) => {
    let buf = '';
    const paras = d.text.split(/\n+/).flatMap((p) => p.match(new RegExp(`[\\s\\S]{1,${CHUNK_CHARS}}`, 'g')) || []);
    for (const para of paras) {
      if (buf && buf.length + para.length > CHUNK_CHARS) { chunks.push({ name: d.name, text: buf }); buf = ''; }
      buf = buf ? `${buf}\n${para}` : para;
    }
    if (buf) chunks.push({ name: d.name, text: buf });
  });
  const q = words(query || '');
  chunks.forEach((c, i) => { c.i = i; c.score = [...words(c.text)].filter((w) => q.has(w)).length; });
  let used = 0;
  const chosen = [...chunks].sort((a, b) => b.score - a.score || a.i - b.i)
    .filter((c) => (used + c.text.length <= PICK_CHARS ? (used += c.text.length, true) : false))
    .sort((a, b) => a.i - b.i);
  let last = null;
  return chosen.map((c) => { const head = c.name !== last ? `## ${c.name} (excerpts)\n` : '…\n'; last = c.name; return head + c.text; }).join('\n');
}

/** The "# Documents" part of the system prompt, or '' with none. */
function promptBlock(query) {
  const docs = list();
  if (!docs.length) return '';
  const total = docs.reduce((n, d) => n + d.text.length, 0);
  const whole = (d) => `## ${d.name}\n${d.text}`;
  let body;
  if (total <= WHOLE_CHARS) body = docs.map(whole).join('\n\n');
  else {
    // Short docs (the job post, the agenda) stay whole; only the long ones are cut down to what the question needs.
    let used = 0;
    const keep = new Set([...docs].sort((a, b) => a.text.length - b.text.length)
      .filter((d) => (used + d.text.length <= SHORT_CHARS ? (used += d.text.length, true) : false)));
    body = [...docs.filter((d) => keep.has(d)).map(whole), pick(docs.filter((d) => !keep.has(d)), query)].join('\n\n');
  }
  return `\n\n# Documents the user added for this call
What the call is about (job post, company, case, agenda, notes…). When the question touches them, answer with their specific facts, names and numbers; never invent beyond them. Don't mention that you were given documents.
${body}`;
}

module.exports = { addFiles, addText, remove, summary, promptBlock, EXTENSIONS, _pick: pick };
