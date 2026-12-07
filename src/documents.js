'use strict';
// Převod nahraných souborů do PDF a spočítání stran.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { PDFDocument } = require('pdf-lib');

const OFFICE_EXT = ['.doc', '.docx', '.odt', '.rtf', '.txt', '.ppt', '.pptx', '.odp', '.xls', '.xlsx', '.ods'];
const IMAGE_EXT = ['.jpg', '.jpeg', '.png'];
const ALLOWED_EXT = ['.pdf', ...OFFICE_EXT, ...IMAGE_EXT];

// LibreOffice zvládá jen omezený počet souběžných převodů – řadíme je do fronty.
let queue = Promise.resolve();
function libreOfficeToPdf(src, outDir) {
  const run = () => new Promise((resolve, reject) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-'));
    execFile(process.env.SOFFICE_BIN || 'soffice', [
      `-env:UserInstallation=file://${profile}`, '--headless', '--norestore',
      '--convert-to', 'pdf', '--outdir', outDir, src,
    ], { timeout: 90_000 }, (err) => {
      fs.rmSync(profile, { recursive: true, force: true });
      if (err) return reject(new Error('Převod do PDF se nezdařil.'));
      const out = path.join(outDir, path.basename(src, path.extname(src)) + '.pdf');
      if (!fs.existsSync(out)) return reject(new Error('Převod do PDF nevytvořil výstup.'));
      resolve(out);
    });
  });
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

async function imageToPdf(src, dest, ext) {
  const pdf = await PDFDocument.create();
  // kopie bufferu – pdf-lib ignoruje byteOffset sdíleného poolu Node.js
  const bytes = new Uint8Array(fs.readFileSync(src));
  const img = ext === '.png' ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
  // A4 na výšku/šířku podle orientace obrázku, okraj 10 mm
  const portrait = img.height >= img.width;
  const [W, H] = portrait ? [595.28, 841.89] : [841.89, 595.28];
  const m = 28.35;
  const scale = Math.min((W - 2 * m) / img.width, (H - 2 * m) / img.height);
  const w = img.width * scale, h = img.height * scale;
  const page = pdf.addPage([W, H]);
  page.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
  fs.writeFileSync(dest, await pdf.save());
  return dest;
}

async function countPdfPages(file) {
  const pdf = await PDFDocument.load(fs.readFileSync(file), { ignoreEncryption: true, updateMetadata: false });
  return pdf.getPageCount();
}

/** Vrací { pdfPath, pages } nebo vyhodí chybu s českou zprávou. */
async function processUpload(storedPath, originalName, workDir) {
  const ext = path.extname(originalName).toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) throw new Error('Nepodporovaný typ souboru. Povolené: PDF, DOC/DOCX, ODT, RTF, TXT, PPT/PPTX, XLS/XLSX, JPG, PNG.');
  let pdfPath;
  if (ext === '.pdf') {
    pdfPath = storedPath;
  } else if (IMAGE_EXT.includes(ext)) {
    try { pdfPath = await imageToPdf(storedPath, storedPath + '.pdf', ext); }
    catch { throw new Error('Obrázek se nepodařilo převést do PDF (poškozený soubor nebo nepodporovaný formát).'); }
  } else {
    // LibreOffice odvozuje název výstupu ze zdroje, proto zdroj dočasně pojmenujeme s příponou
    const withExt = storedPath + ext;
    fs.copyFileSync(storedPath, withExt);
    try { pdfPath = await libreOfficeToPdf(withExt, workDir); }
    finally { fs.rmSync(withExt, { force: true }); }
  }
  let pages;
  try { pages = await countPdfPages(pdfPath); }
  catch { throw new Error('Soubor PDF se nepodařilo přečíst (poškozený nebo chráněný soubor).'); }
  if (!pages) throw new Error('Dokument neobsahuje žádnou stranu.');
  return { pdfPath, pages };
}

module.exports = { processUpload, ALLOWED_EXT };
