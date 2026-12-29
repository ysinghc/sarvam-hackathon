/** The table explorer's view: a semantic table with a highlighted cell, and its controls. */

const $ = (id) => document.getElementById(id);
const MOST_LISTED = 40;

let view = null; // { table, act, status, cursor, cells }

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const indexIn = (items, id) => items.findIndex((item) => item.id === id);
const shown = (cell) => cell.spoken || cell.raw;
const numbered = (items, i) => `${i + 1}. ${items[i].label}`;

/** Whether a part looks like a real table, so that boxed text gets no Explore table button. */
export function looksLikeTable(html) {
  const rows = [...String(html || "").matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) =>
    [...row[1].matchAll(/<t[hd]([^>]*)>([\s\S]*?)<\/t[hd]>/gi)].map((cell) => ({
      text: cell[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
      span: Number(/colspan="?(\d+)/i.exec(cell[1])?.[1] || 1),
    })),
  );
  const filled = rows.filter((row) => row.some((cell) => cell.text));
  if (filled.length < 2) return false;
  const width = Math.max(...filled.map((row) => row.reduce((sum, cell) => sum + Math.min(cell.span, 20), 0)));
  if (width < 2) return false;
  const body = filled[0].length === 1 && filled[0][0].span > 1 ? filled.slice(1) : filled;
  const boxed = body.every((row) => row.length <= 2 && (row.length < 2 || /^\(?\w{0,3}[.)]?$/.test(row[0].text)));
  return !boxed;
}

/** The caption printed inside a table's HTML, as plain text. */
export function tableCaption(html) {
  const found = /<caption[^>]*>([\s\S]*?)<\/caption>/i.exec(String(html || ""));
  if (!found) return "";
  const doc = new DOMParser().parseFromString(found[1], "text/html");
  return (doc.body.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
}

function drawTable(table) {
  const { rows, columns, headers } = table;
  const grid = make("table", { className: "table-grid" });
  grid.append(make("caption", { id: "table-caption", textContent: table.title }));

  // Each column remembers the header cells above it.
  const above = columns.map(() => []);
  const head = make("thead");
  const levels = headers.length ? headers : [columns.map((column, col) => ({ text: column.label, col, rowspan: 1, colspan: 1 }))];
  levels.forEach((line, level) => {
    const tr = make("tr");
    for (const cell of line) {
      const id = `table-h${level}-${cell.col}`;
      const th = make("th", { id, textContent: cell.spoken || cell.text || columns[cell.col].label, rowSpan: cell.rowspan, colSpan: cell.colspan });
      th.scope = cell.colspan > 1 ? "colgroup" : "col";
      th.dataset.col = String(cell.col);
      th.dataset.span = String(cell.colspan);
      th.onclick = () => view.act("read_column", { columnId: columns[cell.col].id });
      for (let c = cell.col; c < cell.col + cell.colspan && c < columns.length; c++) above[c].push(id);
      tr.append(th);
    }
    head.append(tr);
  });
  grid.append(head);

  const cells = new Map();
  const body = make("tbody");
  rows.forEach((row, r) => {
    const tr = make("tr");
    tr.dataset.row = row.id;
    const rowHead = table.rowLabels && row.printed ? `table-r${r}` : "";
    row.cells.forEach((cell, c) => {
      const span = cell.span;
      if (span && (span.row !== r || span.col !== c)) return;
      const isHead = c === 0 && rowHead;
      const node = make(isHead ? "th" : "td", { textContent: shown(cell) });
      if (cell.status === "missing") {
        node.classList.add("missing");
        if (!cell.raw) {
          const dash = make("span", { textContent: "—" });
          dash.setAttribute("aria-hidden", "true");
          node.append(dash, make("span", { className: "sr-only", lang: "en", textContent: "empty" }));
        }
      }
      if (span) {
        node.rowSpan = Math.min(span.rowspan, rows.length - r);
        node.colSpan = Math.min(span.colspan, columns.length - c);
      }
      if (isHead) {
        node.id = rowHead;
        node.scope = node.rowSpan > 1 ? "rowgroup" : "row";
      } else {
        const ids = [...above[c]];
        if (rowHead) {
          const label = row.cells[0].span;
          ids.push(label ? `table-r${label.row}` : rowHead);
        }
        node.setAttribute("headers", ids.join(" "));
      }
      if (columns[c].numeric) node.classList.add("number");
      node.dataset.col = String(c);
      node.dataset.span = String(node.colSpan);
      node.onclick = () => view.act("select_cell", { rowId: row.id, columnId: columns[c].id });
      for (let dr = 0; dr < node.rowSpan; dr++) {
        for (let dc = 0; dc < node.colSpan; dc++) cells.set(`${rows[r + dr].id}:${columns[c + dc].id}`, node);
      }
      tr.append(node);
    });
    body.append(tr);
  });
  grid.append(body);
  $("table-view").replaceChildren(grid);
  return cells;
}

function listOf(id, items, onPick) {
  $(id).replaceChildren(
    ...items.slice(0, MOST_LISTED).map((item, i) => {
      const number = make("span", { className: "explorer-number", textContent: String(i + 1) });
      number.setAttribute("aria-hidden", "true");
      const button = make("button", { type: "button" }, number, item.label);
      button.dataset.id = item.id;
      button.onclick = () => onPick(item.id);
      return make("li", {}, button);
    }),
  );
}

const options = (items) => items.map((item, i) => new Option(numbered(items, i), item.id));

export function buildTable(table, language, act, status) {
  view = { table, act, status, cursor: {}, cells: drawTable(table) };
  const { rows, columns } = table;
  for (const id of ["table-view", "table-columns", "table-rows", "table-go-row", "table-go-col", "table-compare-row", "table-calc-col"]) $(id).lang = language.replace("od-", "or-");
  $("table-go-row").replaceChildren(...options(rows));
  $("table-go-col").replaceChildren(...options(columns));
  $("table-compare-row").replaceChildren(new Option("Choose a row", ""), ...options(rows));
  const numeric = columns.filter((column) => column.numeric);
  $("table-calc-col").replaceChildren(...columns.map((column, i) => new Option(numbered(columns, i), column.id)));
  $("table-calc-col").value = (numeric[0] || columns[0]).id;
  $("table-calc-op").value = numeric.length ? "max" : "count";
  $("table-compare").hidden = !numeric.length || rows.length < 2;
  $("table-summary").hidden = !numeric.length;
  if (numeric[0]) $("table-go-col").value = numeric[0].id;
  listOf("table-columns", columns, (columnId) => act("read_column", { columnId }));
  listOf("table-rows", rows, (rowId) => act("read_row", { rowId }));
  $("table-rows-title").textContent = rows.length > MOST_LISTED ? `Rows (first ${MOST_LISTED}; use Go to a cell for the rest)` : "Rows";
}

/** The cell an action should use when none is chosen yet. */
function here() {
  const { table, cursor } = view;
  const row = table.rows[indexIn(table.rows, cursor.rowId)] || table.rows[0];
  const column = table.columns[indexIn(table.columns, cursor.columnId)] || table.columns.find((c) => c.numeric) || table.columns[0];
  return { rowId: row.id, columnId: column.id };
}

export function renderTable(cursor) {
  if (!view) return;
  view.cursor = cursor || {};
  const { rows, columns } = view.table;
  const r = indexIn(rows, view.cursor.rowId);
  const c = indexIn(columns, view.cursor.columnId);
  $("explorer-where").textContent =
    r < 0 || c < 0 ? `Overview · ${rows.length} rows, ${columns.length} columns` : `Row ${r + 1} of ${rows.length} · Column ${c + 1} of ${columns.length}`;
  $("table-prev-row").disabled = r === 0;
  $("table-next-row").disabled = r === rows.length - 1;
  $("table-prev-col").disabled = c === 0;
  $("table-next-col").disabled = c === columns.length - 1;
  $("table-back").disabled = !view.cursor.history?.length;
  if (r >= 0) $("table-go-row").value = rows[r].id;
  if (c >= 0) {
    $("table-go-col").value = columns[c].id;
    if (columns[c].numeric || $("table-calc-op").value === "count") $("table-calc-col").value = columns[c].id;
  }
  for (const [id, current] of [["table-rows", view.cursor.rowId], ["table-columns", view.cursor.columnId]]) {
    for (const button of $(id).querySelectorAll("button")) {
      if (button.dataset.id === current) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }
  for (const node of view.cells.values()) node.removeAttribute("aria-current");
  view.cells.get(`${view.cursor.rowId}:${view.cursor.columnId}`)?.setAttribute("aria-current", "true");
  lightTable(null);
}

/** Light a cell ("r1:c2"), a whole row ("r1:") or a whole column (":c2"). */
export function lightTable(spot) {
  if (!view) return;
  const { rows, columns } = view.table;
  const at = spot || (view.cursor.rowId && view.cursor.columnId ? `${view.cursor.rowId}:${view.cursor.columnId}` : "");
  const [rowId = "", columnId = ""] = at.split(":");
  const r = indexIn(rows, rowId);
  const c = indexIn(columns, columnId);
  const box = $("table-view");
  box.querySelectorAll(".lit, .lane").forEach((node) => node.classList.remove("lit", "lane"));
  let target = null;
  if (r >= 0 && c >= 0) {
    target = view.cells.get(`${rowId}:${columnId}`);
    for (const column of columns) view.cells.get(`${rowId}:${column.id}`)?.classList.add("lane");
    for (const row of rows) view.cells.get(`${row.id}:${columnId}`)?.classList.add("lane");
    target?.classList.remove("lane");
    target?.classList.add("lit");
  } else if (r >= 0) {
    for (const column of columns) view.cells.get(`${rowId}:${column.id}`)?.classList.add("lit");
    target = view.cells.get(`${rowId}:${columns[0].id}`);
  } else if (c >= 0) {
    for (const row of rows) view.cells.get(`${row.id}:${columnId}`)?.classList.add("lit");
    target = view.cells.get(`${rows[0].id}:${columnId}`);
  }
  if (c >= 0) {
    for (const th of box.querySelectorAll("thead th")) {
      const start = Number(th.dataset.col);
      if (c >= start && c < start + Number(th.dataset.span)) th.classList.add("lane");
    }
  }
  $("table-lit").textContent =
    r >= 0 && c >= 0
      ? `Highlighted: ${rows[r].label}, ${columns[c].label}`
      : r >= 0
        ? `Highlighted row: ${rows[r].label}`
        : c >= 0
          ? `Highlighted column: ${columns[c].label}`
          : "The whole table. Click a cell to hear it, or a heading to hear its column.";
  if (target) {
    const outer = box.getBoundingClientRect();
    const inner = target.getBoundingClientRect();
    if (inner.top < outer.top + 40 || inner.bottom > outer.bottom) box.scrollTop += inner.top - outer.top - box.clientHeight / 2;
    if (inner.left < outer.left || inner.right > outer.right) box.scrollLeft += inner.left - outer.left - box.clientWidth / 3;
  }
}

export const moveInTable = (axis, delta) => view?.act("move_cell", { axis, delta });

export function clearTable() {
  view = null;
  $("table-view").replaceChildren();
}

export function bindTable() {
  const on = (id, run) => ($(id).onclick = () => view && run(view));
  on("table-prev-row", () => moveInTable("row", -1));
  on("table-next-row", () => moveInTable("row", 1));
  on("table-prev-col", () => moveInTable("column", -1));
  on("table-next-col", () => moveInTable("column", 1));
  on("table-explain", (v) => v.act("explain_cell", here()));
  on("table-read-row", (v) => v.act("read_row", { rowId: here().rowId }));
  on("table-read-col", (v) => v.act("read_column", { columnId: here().columnId }));
  on("table-summary", (v) => v.act("summary"));
  on("table-back", (v) => v.act("back"));
  on("table-overview", (v) => v.act("overview"));
  on("table-repeat", (v) => v.act("repeat"));
  const submit = (id, run) =>
    ($(id).onsubmit = (event) => {
      event.preventDefault();
      if (view) run(view);
    });
  submit("table-go", (v) => v.act("select_cell", { rowId: $("table-go-row").value, columnId: $("table-go-col").value }));
  submit("table-compare", (v) => {
    const otherRowId = $("table-compare-row").value;
    if (!otherRowId) return v.status("Choose the row to compare with.");
    const { rowId, columnId } = here();
    const column = v.table.columns[indexIn(v.table.columns, columnId)];
    v.act("compare_rows", { rowId, otherRowId, ...(column.numeric ? { columnId } : {}) });
  });
  submit("table-calc", (v) => v.act("aggregate", { operation: $("table-calc-op").value, columnId: $("table-calc-col").value }));
}
