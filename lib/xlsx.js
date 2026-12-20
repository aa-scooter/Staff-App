// ---- Minimal .xlsx writer (20/12/2026), used only by lib/fullExport.js. ----
// No npm dependency: an .xlsx is a zip of small XML files, and Node's zlib
// covers the compression. Text is always written as literal text (never a
// formula), numbers as numbers, blanks as genuinely empty cells.
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.content, 'utf8');
    const data = zlib.deflateRawSync(raw);
    const meta = Buffer.alloc(26); // fields shared by local + central headers
    meta.writeUInt16LE(20, 0);      // version needed
    meta.writeUInt16LE(0x0800, 2);  // UTF-8 names
    meta.writeUInt16LE(8, 4);       // deflate
    meta.writeUInt16LE(0, 6);       // time
    meta.writeUInt16LE(0x21, 8);    // date (1980-01-01)
    meta.writeUInt32LE(crc32(raw), 10);
    meta.writeUInt32LE(data.length, 14);
    meta.writeUInt32LE(raw.length, 18);
    meta.writeUInt16LE(name.length, 22);
    meta.writeUInt16LE(0, 24);      // extra length
    const local = Buffer.concat([Buffer.from([0x50, 0x4B, 3, 4]), meta, name, data]);
    const tail = Buffer.alloc(14);  // comment, disk, int attrs, ext attrs, offset
    tail.writeUInt32LE(offset, 10);
    centrals.push(Buffer.concat([Buffer.from([0x50, 0x4B, 1, 2, 20, 0]), meta, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function esc(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
function cellXml(v, ref, bold) {
  if (v === null || v === undefined || v === '') return '';
  const style = bold ? ' s="1"' : '';
  if (typeof v === 'number' && isFinite(v)) return `<c r="${ref}"${style}><v>${v}</v></c>`;
  return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(String(v).slice(0, 32000))}</t></is></c>`;
}
function sheetXml(rows) {
  const widths = [];
  rows.slice(0, 300).forEach((r) => r.forEach((v, i) => {
    const len = v === null || v === undefined ? 0 : String(v).split('\n')[0].length;
    widths[i] = Math.min(60, Math.max(widths[i] || 8, len + 2));
  }));
  const cols = Array.from(widths, (w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w || 8}" customWidth="1"/>`).join('');
  const body = rows.map((r, ri) =>
    `<row r="${ri + 1}">${r.map((v, ci) => cellXml(v, colName(ci) + (ri + 1), ri === 0)).join('')}</row>`).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    (cols ? `<cols>${cols}</cols>` : '') + `<sheetData>${body}</sheetData></worksheet>`;
}

// tabs: [{ name, rows: [[header...], [...], ...] }] -> Buffer
function buildXlsx(tabs) {
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const P = 'http://schemas.openxmlformats.org/package/2006';
  const T = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return zip([
    { name: '[Content_Types].xml', content: `${H}<Types xmlns="${P}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${T}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${T}.styles+xml"/>${tabs.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${T}.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', content: `${H}<Relationships xmlns="${P}/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', content: `${H}<workbook xmlns="${M}" xmlns:r="${R}"><sheets>${tabs.map((t, i) => `<sheet name="${esc(t.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', content: `${H}<Relationships xmlns="${P}/relationships">${tabs.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${tabs.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', content: `${H}<styleSheet xmlns="${M}"><fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    ...tabs.map((t, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, content: sheetXml(t.rows) }))
  ]);
}

module.exports = { buildXlsx };
