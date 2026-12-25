// CSV files are built in memory during a session and downloaded through the
// browser at the end (Chrome saves them to its download folder).

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** 20261223_142501, as in the local app's file names. */
export function fileStamp(d = new Date()) {
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 2026-12-23T14:25:01 (local time, like Python's datetime.now().isoformat(timespec="seconds")). */
export function isoSeconds(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 14:25:01 */
export function clockTime(d = new Date()) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function cell(value) {
    if (value === null || value === undefined) return '';
    const s = String(value);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Same layout as Python's csv.DictWriter: header row, CRLF line ends, missing keys empty. */
export function toCsv(fields, rows) {
    const out = [fields.map(cell).join(',')];
    for (const row of rows) out.push(fields.map((f) => cell(row[f])).join(','));
    return out.join('\r\n') + '\r\n';
}

/** Save text (or a Blob, such as the session video) through the browser's downloads. */
export function download(filename, text, type = 'text/csv') {
    const url = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type: `${type};charset=utf-8` }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Download several files a moment apart (Chrome asks once to allow multiple downloads). */
export async function downloadAll(files) {
    for (const [i, f] of files.entries()) {
        if (i) await new Promise((r) => setTimeout(r, 400));
        download(f.name, f.text);
    }
}

/** Keep only characters that are safe in a file name. */
export function safeName(s) {
    return String(s || '').trim().replace(/[^A-Za-z0-9_\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}
