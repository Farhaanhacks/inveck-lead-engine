import { inflateRawSync } from 'node:zlib';

/**
 * The first sheet of an .xlsx workbook as rows of text, read with no library (an .xlsx is a zip of XML files). Formulas are read as the
 * value Excel last saved. Throws when the file is not a readable workbook.
 */
export function readXlsx(buf: Uint8Array): string[][] {
  const b = Buffer.from(buf);
  const files = unzip(b);
  const sheetName = [...files.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((x, y) => num(x) - num(y))[0];
  if (!sheetName) throw new Error('No sheet found in the workbook.');
  const strings = [...(files.get('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]));
  const rows: string[][] = [];
  for (const r of files.get(sheetName)!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+)\d+"/.exec(c[1])?.[1];
      const body = c[2] ?? '';
      if (!ref || !body) continue;
      const type = /\bt="(\w+)"/.exec(c[1])?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      row[column(ref)] = type === 's' ? (strings[Number(v)] ?? '') : type === 'inlineStr' ? text(body) : decode(v ?? '');
    }
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows;
}

const num = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);
const column = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
/** The text of a shared string or inline string: every <t> run, in order. */
const text = (xml: string) => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join('');

function unzip(b: Buffer): Map<string, string> {
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (b.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('That is not an Excel (.xlsx) file.');
  const out = new Map<string, string>();
  let p = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0 && b.readUInt32LE(p) === 0x02014b50; n--) {
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const skip = b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + skip;
    if (!/^xl\/(worksheets\/sheet\d+|sharedStrings)\.xml$/.test(name)) continue;
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = b.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
  }
  return out;
}
