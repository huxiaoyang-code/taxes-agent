export function parseCsv(text, lineNumbers, {strict=false}={}) {
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], field = "", inQ = false, line = 1, start = 1;
  let closedQuote = false;
  function finishRow() {
    row.push(field);
    if (row.some(cell => cell.trim() !== "")) {
      rows.push(row);
      lineNumbers?.push(start);
    }
    row = []; field = ""; closedQuote = false; start = line + 1;
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else { inQ = false; closedQuote = strict; }
      }
      else field += c;
    } else if (c === '"') {
      if (strict && (closedQuote || field.trim() !== "")) throw new Error("csv_format_invalid");
      inQ = true;
    }
    else if (c === ",") { row.push(field); field = ""; closedQuote = false; }
    else if (c === "\n") finishRow();
    else if (c !== "\r") {
      if (closedQuote && c.trim() !== "") throw new Error("csv_format_invalid");
      field += c;
    }
    if (c === "\n") line++;
  }
  if (strict && inQ) throw new Error("csv_format_invalid");
  if (field !== "" || row.length) finishRow();
  return rows;
}
