"""Deterministic table explorer: read an HTML table into rows and columns, then navigate and calculate exactly."""

from __future__ import annotations

import json
import re
import unicodedata
from decimal import ROUND_HALF_UP, Decimal, localcontext
from html.parser import HTMLParser
from pathlib import Path

from .explorer import MAX_HISTORY, SCHEMA_VERSION, GraphError, _bbox, clip, fill, fold, phrases, sentence, speak_list
from .page import boxed_text, digits, language_of, say_rows, table_rows, tidy

MAX_ROWS = 200
MAX_COLUMNS = 30
MAX_HTML = 60_000
MAX_CELL = 300
MAX_TABLE = 150_000
PAGE_SIZE = 12
LISTED = 12
TABLE_PHRASES = json.loads((Path(__file__).parent / "table_phrases.json").read_text(encoding="utf-8"))

TABLE_ACTIONS = {
    "overview", "list_columns", "list_rows", "select_cell", "move_cell", "read_row", "read_column",
    "explain_cell", "compare_cells", "compare_rows", "aggregate", "summary", "back", "repeat",
}
OPERATIONS = ("max", "min", "sum", "mean", "count")
MISSING = {"", "-", "--", "–", "—", "n/a", "na", "nil", "none", "?", "...", "…"}
TOTAL = re.compile(r"^(?:grand\s+)?(?:sub)?total\b|^sum$|^overall total|^कुल|^योग|^মোট|^एकूण|^மொத்தம்", re.I)


def words_of(table: dict) -> dict:
    return TABLE_PHRASES.get(table.get("language") or "en-IN", TABLE_PHRASES["en-IN"])


# ---- numbers ----

CURRENCY = r"₹|\$|€|£|¥|Rs\.?|INR|USD"
NUMBER = r"(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+)(?:\.\d+)?|\.\d+"
VALUE = re.compile(
    rf"^(?P<sign1>[+-])?\s*(?P<cur>{CURRENCY})?\s*(?P<sign2>[+-])?(?P<num>{NUMBER})"
    r"(?:\s*(?:[eE]|[x×*]\s*10\s*\^?)\s*(?P<exp>[+-]?\d{1,3}))?"
    r"\s*(?P<unit>%|[°º]?\s?[^\W\d_][\w°/²³µμ.%-]*(?:\s[^\W\d_][\w°/²³µμ.%-]*)?)?$"
)
UNIT_IN_LABEL = re.compile(r"[(\[]\s*([^()\[\]]{1,16})\s*[)\]]\s*$")
SUPERSCRIPTS = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻", "0123456789-")


def ascii_digits(text: str) -> str:
    return "".join(str(unicodedata.digit(c)) if c.isdecimal() else c for c in text)


def parse_number(raw: str) -> tuple[Decimal, str] | None:
    """A cell's exact value and unit, or None when the cell is not one plain number."""
    text = ascii_digits(raw.strip()).replace("−", "-").replace("–", "-")
    text = re.sub(r"10([⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+)", lambda m: "10^" + m[1].translate(SUPERSCRIPTS), text)
    if not text or len(text) > 40:
        return None
    found = VALUE.match(text)
    if not found or (found["sign1"] and found["sign2"]) or (found["cur"] and found["unit"]):
        return None
    unit = (found["unit"] or "").strip()
    if unit and (len(unit) > 16 or unit.lower() in {"to", "and", "or", "of", "st", "nd", "rd", "th"}):
        return None
    number = found["num"].replace(",", "")
    if len(number) > 24:
        return None
    value = Decimal(number)
    if found["exp"]:
        exponent = int(found["exp"])
        if abs(exponent) > 60:
            return None
        value = value.scaleb(exponent)
    if (found["sign1"] or found["sign2"]) == "-":
        value = -value
    return value, found["cur"] or unit


def show(value: Decimal) -> str:
    text = format(value, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def with_unit(value: Decimal, unit: str) -> str:
    text = show(value)
    if not unit:
        return text
    if re.fullmatch(CURRENCY, unit):
        return f"{unit}{text}" if len(unit) == 1 else f"{unit} {text}"
    return f"{text}{unit}" if unit == "%" or unit.startswith(("°", "º")) else f"{text} {unit}"


def unit_key(unit: str) -> str:
    return unit.lower().rstrip(".").replace(" ", "")


# ---- parsing ----

class _Reader(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[dict] = []
        self.caption: list[str] = []
        self.group = "tbody"
        self.depth = 0
        self.row: dict | None = None
        self.cell: dict | None = None
        self.in_caption = False
        self.hidden = 0

    def close_cell(self) -> None:
        if self.cell is not None and self.row is not None:
            self.cell["text"] = tidy("".join(self.cell.pop("parts")))[:MAX_CELL]
            self.row["cells"].append(self.cell)
        self.cell = None

    def close_row(self) -> None:
        self.close_cell()
        if self.row is not None and self.row["cells"]:
            self.rows.append(self.row)
        self.row = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ("script", "style"):
            self.hidden += 1
        elif tag == "table":
            self.depth += 1
        elif self.depth > 1:
            return
        elif tag == "caption":
            self.in_caption = True
        elif tag in ("thead", "tbody", "tfoot"):
            self.close_row()
            self.group = tag
        elif tag == "tr":
            self.close_row()
            self.row = {"group": self.group, "cells": []}
        elif tag in ("td", "th"):
            self.close_cell()
            if self.row is None:
                self.row = {"group": self.group, "cells": []}

            def span(name: str, most: int) -> int:
                value = str(attrs.get(name) or "1").strip()
                return max(1, min(most, int(value))) if re.fullmatch(r"[0-9]{1,4}", value) else 1

            self.cell = {"parts": [], "th": tag == "th", "rows": span("rowspan", MAX_ROWS), "cols": span("colspan", MAX_COLUMNS)}
        elif tag == "br" and self.cell is not None:
            self.cell["parts"].append(", ")
        elif tag in ("p", "div", "li") and self.cell is not None:
            self.cell["parts"].append(" ")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.hidden = max(0, self.hidden - 1)
        elif tag == "table":
            if self.depth == 1:
                self.close_row()
            self.depth = max(0, self.depth - 1)
        elif self.depth > 1:
            return
        elif tag == "caption":
            self.in_caption = False
        elif tag in ("td", "th"):
            self.close_cell()
        elif tag == "tr":
            self.close_row()
        elif tag in ("thead", "tbody", "tfoot"):
            self.close_row()
            self.group = "tbody"

    def handle_data(self, data):
        if self.hidden:
            return
        if self.in_caption:
            self.caption.append(data)
        elif self.cell is not None:
            self.cell["parts"].append(data)


def _grid(rows: list[dict]) -> tuple[list[list[dict | None]], int]:
    grid: list[list[dict | None]] = []
    width = 0
    placed: dict[tuple[int, int], dict] = {}
    for r, row in enumerate(rows):
        c = 0
        for cell in row["cells"]:
            while (r, c) in placed:
                c += 1
            if c > MAX_COLUMNS:
                break
            cell["at"] = (r, c)
            cell["rows"] = min(cell["rows"], len(rows) - r)
            cell["cols"] = min(cell["cols"], MAX_COLUMNS + 1 - c)
            for dr in range(cell["rows"]):
                for dc in range(cell["cols"]):
                    placed.setdefault((r + dr, c + dc), cell)
            c += cell["cols"]
            width = max(width, c)
    for r in range(len(rows)):
        grid.append([placed.get((r, c)) for c in range(width)])
    return grid, width


def _text(cell: dict | None) -> str:
    return cell["text"] if cell else ""


def _numeric(text: str) -> bool:
    return parse_number(text) is not None


def _header_count(rows: list[dict], grid: list[list[dict | None]], width: int) -> int:
    head = sum(1 for row in rows if row["group"] == "thead")
    if head and all(row["group"] == "thead" for row in rows[:head]) and head < len(rows):
        return min(head, 3)
    count = 0
    for row in rows[:3]:
        if row["cells"] and all(cell["th"] for cell in row["cells"]):
            count += 1
        else:
            break
    if 0 < count < len(rows):
        return count
    first = [t for t in map(_text, grid[0]) if t]
    body = [[t for t in map(_text, line) if t] for line in grid[1:]]
    if not first or not body:
        return 0
    if any(_numeric(t) for t in first):
        # Headings such as years are numbers too, but only when the body below is also numeric.
        years = all(re.fullmatch(r"(1[89]|20)\d\d", t) for t in first if _numeric(t))
        if not (years and any(_numeric(t) for line in body for t in line) and not all(_numeric(t) for t in first)):
            return 0
    count = 1
    spans = [cell for cell in rows[0]["cells"] if cell["cols"] > 1 or cell["rows"] > 1]
    if spans and len(rows) > 2:
        second = [t for t in map(_text, grid[1]) if t]
        if second and not any(_numeric(t) for t in second):
            count = 2
    return count


def parse_table_model(html: str, source: dict | None = None, language: str = "en-IN", caption: str = "") -> dict:
    """An HTML table as columns and rows, keeping each cell's printed text and where it came from."""
    if not html or len(html) > MAX_HTML:
        raise GraphError("This table is too large to explore." if html else "This table is empty.")
    flat = table_rows(html) if not re.search(r"span\W*\d{5}", html) else []
    if flat and boxed_text(flat):
        raise GraphError("This looks like boxed text rather than a table.")
    reader = _Reader()
    reader.feed(html)
    reader.close()
    reader.close_row()
    rows = [row for row in reader.rows if any(cell["text"] for cell in row["cells"])][: MAX_ROWS + 10]
    for row in rows:
        row["cells"] = row["cells"][: MAX_COLUMNS + 1]
    if not rows:
        raise GraphError("No rows were found in this table.")
    grid, width = _grid(rows)
    title = clip(tidy("".join(reader.caption)) or caption, 160)
    if width > 1 and len(rows) > 2 and len(rows[0]["cells"]) == 1 and rows[0]["cells"][0]["cols"] >= width:
        title = title or rows[0]["cells"][0]["text"]
        rows, grid = rows[1:], grid[1:]
    if width < 2 or len(rows) < 2:
        raise GraphError("This table has too few rows or columns to explore.")

    language = language if language in TABLE_PHRASES else "en-IN"
    words = TABLE_PHRASES[language]
    heads = _header_count(rows, grid, width)
    body = grid[heads:]
    if not body:
        raise GraphError("This table has no data rows.")
    limitations: list[str] = []
    if not heads:
        limitations.append(words["no_headers"])
    columns_n, rows_n = min(width, MAX_COLUMNS), min(len(body), MAX_ROWS)
    if width > MAX_COLUMNS or len(body) > MAX_ROWS:
        limitations.append(fill(words["cut"], rows=rows_n, columns=columns_n))

    columns = []
    for c in range(columns_n):
        parts: list[str] = []
        for r in range(heads):
            text = _text(grid[r][c])
            if text and text not in parts:
                parts.append(text)
        printed = ", ".join(parts)
        unit = next((found for part in reversed(parts) if (found := UNIT_IN_LABEL.search(part))), None)
        columns.append({
            "id": f"c{c + 1}",
            "label": printed or fill(words["column_n"], n=c + 1),
            "printed": printed,
            "unit": unit[1].strip() if unit else "",
            "numeric": False,
        })

    header_rows = []
    for r in range(heads):
        line = []
        for c in range(columns_n):
            cell = grid[r][c]
            if cell and cell["at"] == (rows[r]["cells"][0]["at"][0], c):
                line.append({"text": cell["text"], "col": c, "rowspan": min(cell["rows"], heads - r), "colspan": min(cell["cols"], columns_n - c)})
        header_rows.append(line)

    first = [_text(line[0]) for line in body[:rows_n]]
    filled = [t for t in first if t]
    labelled = bool(filled) and (
        any(line[0] and line[0]["th"] for line in body[:rows_n])
        or sum(not _numeric(t) for t in filled) >= len(filled) / 2
        or len(set(filled)) == len(filled)
    )

    out_rows = []
    for r, line in enumerate(body[:rows_n]):
        cells = []
        for c in range(columns_n):
            cell = line[c]
            raw = _text(cell)
            item = {"columnId": columns[c]["id"], "raw": raw, "status": "missing" if raw.lower() in MISSING else "text"}
            if cell and (cell["rows"] > 1 or cell["cols"] > 1):
                origin = cell["at"][0] - rows[heads]["cells"][0]["at"][0]
                item["span"] = {"row": max(0, origin), "col": cell["at"][1], "rowspan": cell["rows"], "colspan": cell["cols"]}
            number = parse_number(raw) if item["status"] != "missing" else None
            if number:
                item.update(value=show(number[0]), unit=number[1] or columns[c]["unit"], status="valid")
            cells.append(item)
        printed = first[r] if labelled else ""
        out_rows.append({
            "id": f"r{r + 1}",
            "label": printed or fill(words["row_n"], n=r + 1),
            "printed": printed,
            "total": rows[heads + r]["group"] == "tfoot" or bool(TOTAL.match(first[r])),
            "cells": cells,
        })

    # Two rows with one name are told apart by their number.
    seen: dict[str, int] = {}
    for row in out_rows:
        seen[fold(row["label"])] = seen.get(fold(row["label"]), 0) + 1
    for r, row in enumerate(out_rows):
        if seen[fold(row["label"])] > 1:
            row["label"] = f"{row['label']} ({fill(words['row_n'], n=r + 1)})"

    for c, column in enumerate(columns):
        present = [row["cells"][c] for row in out_rows if row["cells"][c]["status"] != "missing"]
        numbers = sum(cell["status"] == "valid" for cell in present)
        column["numeric"] = numbers > 0 and numbers >= len(present) / 2 and not (c == 0 and labelled and numbers == len(present) and _is_index(present))
        if column["numeric"] and not column["unit"]:
            units = {cell["unit"] for cell in present if cell["status"] == "valid"}
            column["unit"] = units.pop() if len(units) == 1 else ""

    source = source or {}
    table = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": "table",
        "title": title or words["table"],
        "caption": title,
        "language": language,
        "source": {
            "page": int(source.get("page") or 1),
            "partIndex": int(source.get("partIndex") or 0),
            "bbox": _bbox(source.get("bbox")) or [0, 0, 1, 1],
        },
        "overview": "",
        "headers": header_rows,
        "rowLabels": labelled,
        "columns": columns,
        "rows": out_rows,
        "limitations": limitations,
        "provenance": {"parser": "table-explorer", "version": 1},
    }
    if len(json.dumps(table, ensure_ascii=False).encode()) > MAX_TABLE:
        raise GraphError("This table is too large to explore.")
    return table


def _is_index(cells: list[dict]) -> bool:
    """A first column of 1, 2, 3 only numbers the rows."""
    values = [Decimal(cell["value"]) for cell in cells]
    return len(values) > 1 and all(b - a == 1 for a, b in zip(values, values[1:])) and values[0] in (0, 1)


def add_spoken(table: dict, html: str, spoken: str) -> dict:
    """Reuse the narration already made for this table: its introduction, and its translated words."""
    spoken = (spoken or "").strip()
    if not spoken or re.search(r"span\W*\d{5}", html):
        return table
    flat = table_rows(html)
    if not flat:
        return table
    original = say_rows(flat)
    joined = re.sub(r"\s+", " ", spoken)
    printed = language_of(" ".join(map(" ".join, flat)), table["language"])
    if printed == table["language"]:
        start = joined.find(re.sub(r"\s+", " ", original[0])[:40]) if original else -1
        if start > 0:
            table["overview"] = clip(joined[:start], 400)
        return table

    # Translated narration keeps the "heading: value; heading: value" shape of say_rows.
    head, *body = flat
    if len(set(head)) == 1 and len(head) > 1:
        return table
    expected = [[(h, v) for h, v in zip(head, row) if v] for row in body]
    expected = [pairs for pairs in expected if pairs]
    lines = [line.strip() for line in spoken.splitlines() if line.strip()]
    # A long row may arrive in several pieces, so rows are put back together from the end.
    told: list[str] = []
    for pairs in reversed(expected):
        line = ""
        while lines and (not line or line.count(";") < len(pairs) - 1):
            line = f"{lines.pop()} {line}".strip()
        if not line:
            return table
        told.insert(0, line)
    intro = lines
    if not intro:
        return table
    known: dict[str, str] = {}
    for pairs, line in zip(expected, told):
        pieces = [piece.strip() for piece in line.rstrip(".।").split(";")]
        if len(pieces) != len(pairs):
            return table
        for (h, v), piece in zip(pairs, pieces):
            if h and h != v:
                if ":" not in piece:
                    return table
                said_h, said_v = (part.strip() for part in piece.split(":", 1))
                if digits(h) - digits(said_h) or digits(v) - digits(said_v):
                    return table
                known.setdefault(h, said_h)
                known.setdefault(v, said_v)
            else:
                if digits(v) - digits(piece):
                    return table
                known.setdefault(v, piece)

    def say(text: str) -> str:
        return clip(known.get(text, text), MAX_CELL)

    for column in table["columns"]:
        if column["printed"] in known:
            column["label"] = say(column["printed"])
    for line in table["headers"]:
        for cell in line:
            cell["spoken"] = say(cell["text"])
    for row in table["rows"]:
        if row["printed"] in known:
            row["label"] = row["label"].replace(row["printed"], say(row["printed"]), 1)
        for cell in row["cells"]:
            if cell["status"] == "text" and cell["raw"] in known and known[cell["raw"]] != cell["raw"]:
                cell["spoken"] = say(cell["raw"])
    table["overview"] = clip(" ".join(intro), 400)
    return table


SAMPLE_PAGES = Path(__file__).parent.parent / "samples" / "pages"


def sample_table(sample: str, part_index: int) -> tuple[str, dict] | None:
    """The table of a sample page, read from the server's own copy."""
    name = str(sample).rstrip("/").split("/")[-1]
    if not re.fullmatch(r"[a-z0-9-]+", name):
        return None
    path = SAMPLE_PAGES / name / "page.json"
    if not path.is_file():
        return None
    page = json.loads(path.read_text(encoding="utf-8"))
    parts = page.get("parts") or []
    if not 0 <= part_index < len(parts) or parts[part_index].get("kind") != "table":
        return None
    part = parts[part_index]
    after = parts[part_index + 1] if part_index + 1 < len(parts) else {}
    caption = after.get("text", "") if after.get("kind") == "text" and re.match(r"table\s*\d", after.get("text", ""), re.I) else ""
    source = {"page": 1, "partIndex": part_index, "bbox": part["box"]}
    table = parse_table_model(part["text"], source, page["language"], caption)
    return name, add_spoken(table, part["text"], part.get("spoken", ""))


# ---- speaking ----

def fresh_table_cursor() -> dict:
    return {"rowId": None, "columnId": None, "history": [], "lastAction": None, "lastSpoken": "", "lastSegments": []}


def spot(row: dict | None = None, column: dict | None = None) -> str | None:
    if not row and not column:
        return None
    return f"{row['id'] if row else ''}:{column['id'] if column else ''}"


def seg(text: str, at: str | None = None) -> dict:
    return {"text": text, "nodeId": at}


def value_of(table: dict, cell: dict) -> str:
    if cell["status"] == "missing":
        return words_of(table)["empty"]
    return cell.get("spoken") or cell["raw"]


def listed(table: dict, labels: list[str]) -> str:
    if len(labels) > LISTED:
        return fill(words_of(table)["more_items"], list=", ".join(labels[:LISTED]), count=len(labels) - LISTED)
    return speak_list(table, labels)


def overview_lines(table: dict) -> list[str]:
    words = words_of(table)
    lines = []
    if table["caption"] and not (table["overview"] and language_of(table["caption"], table["language"]) != table["language"]):
        lines.append(sentence(table, table["caption"]))
    if table["overview"]:
        lines.append(sentence(table, table["overview"]))
    lines.append(fill(words["size"], rows=len(table["rows"]), columns=len(table["columns"])))
    lines.append(fill(words["columns"], list=listed(table, [c["label"] for c in table["columns"]])))
    lines += table["limitations"]
    return lines


def cell_line(table: dict, r: int, c: int) -> str:
    words = words_of(table)
    row, column = table["rows"][r], table["columns"][c]
    cell = row["cells"][c]
    key = "cell_label" if c == 0 and row["printed"] else "cell"
    line = fill(words[key], r=r + 1, c=c + 1, row=row["label"], column=column["label"], value=value_of(table, cell))
    return f"{line} {words['merged']}" if cell.get("span") else line


def pair(table: dict, label: str, cell: dict) -> str:
    return fill(words_of(table)["pair"], label=label, value=value_of(table, cell))


# ---- calculating ----

def numbers_in(table: dict, c: int, chosen: list[int] | None = None) -> tuple[list[tuple[int, Decimal]], list[str], str, str | None]:
    """(row index, value) pairs of a column, what was left out, the unit, and why it cannot be used."""
    rows = table["rows"]
    indexes = chosen if chosen is not None else [r for r, row in enumerate(rows) if not row["total"]]
    left = [] if chosen is not None else [row["label"] for row in rows if row["total"]]
    found, units = [], {}
    for r in indexes:
        cell = rows[r]["cells"][c]
        if cell["status"] != "valid":
            left.append(rows[r]["label"])
            continue
        if cell.get("span"):
            return [], left, "", "spanned"
        units.setdefault(unit_key(cell["unit"]), cell["unit"])
        found.append((r, Decimal(cell["value"])))
    if len(units) > 1:
        return [], left, "", "mixed_units"
    if not found:
        return [], left, "", "not_numeric"
    return found, left, next(iter(units.values())), None


def aggregate(table: dict, c: int, operation: str, chosen: list[int] | None = None) -> tuple[list[dict], dict, str | None]:
    words = words_of(table)
    column = table["columns"][c]
    here = spot(None, column)
    if operation == "count":
        indexes = chosen if chosen is not None else range(len(table["rows"]))
        n = sum(table["rows"][r]["cells"][c]["status"] != "missing" for r in indexes)
        return [seg(fill(words["count"], column=column["label"], value=n), here)], {"operation": "count", "value": str(n), "count": n}, None
    if not column["numeric"]:
        return [seg(fill(words["not_numeric"], column=column["label"]), here)], {}, "unavailable"
    found, left, unit, problem = numbers_in(table, c, chosen)
    if problem:
        return [seg(fill(words[problem], column=column["label"]), here)], {}, "unavailable"
    values = [v for _, v in found]
    result: dict = {"operation": operation, "unit": unit, "count": len(values), "excluded": left, "columnId": column["id"]}
    lines: list[dict] = []
    with localcontext() as ctx:
        ctx.prec = 100
        if operation in ("max", "min"):
            best = max(values) if operation == "max" else min(values)
            who = [r for r, v in found if v == best]
            result.update(value=show(best), rowIds=[table["rows"][r]["id"] for r in who])
            names = listed(table, [table["rows"][r]["label"] for r in who])
            lines.append(seg(fill(words[operation], column=column["label"], value=with_unit(best, unit), who=names), spot(table["rows"][who[0]], column)))
        elif operation == "sum":
            total = sum(values, Decimal(0))
            result["value"] = show(total)
            lines.append(seg(fill(words["sum"], column=column["label"], value=with_unit(total, unit)), here))
        else:
            total = sum(values, Decimal(0))
            exact = total / len(values)
            places = max(2, max(-v.as_tuple().exponent for v in values))
            mean = exact.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
            result["value"] = show(mean)
            lines.append(seg(fill(words["mean"], column=column["label"], value=with_unit(mean, unit)), here))
            if mean * len(values) != total:
                result["roundedTo"] = places
                lines.append(seg(fill(words["rounded"], n=places), here))
    note = fill(words["used"], n=len(values))
    if left:
        note += " " + fill(words["excluded"], list=listed(table, left))
    lines.append(seg(note, here))
    return lines, result, None


def compare(table: dict, a: tuple[int, int], b: tuple[int, int]) -> tuple[list[dict], dict, str | None]:
    words = words_of(table)
    (ra, ca), (rb, cb) = a, b
    rows, columns = table["rows"], table["columns"]
    if a == b:
        return [seg(words["same_cell"], spot(rows[ra], columns[ca]))], {}, "invalid_args"
    one, two = rows[ra]["cells"][ca], rows[rb]["cells"][cb]

    def name(r: int, c: int) -> str:
        if ca == cb:
            return rows[r]["label"]
        if ra == rb:
            return columns[c]["label"]
        return f"{rows[r]['label']}, {columns[c]['label']}"

    na, nb = name(ra, ca), name(rb, cb)
    at_a, at_b = spot(rows[ra], columns[ca]), spot(rows[rb], columns[cb])
    lines = [seg(pair(table, na, one), at_a), seg(pair(table, nb, two), at_b)]
    result = {"a": one["raw"], "b": two["raw"]}
    if one["status"] != "valid" or two["status"] != "valid" or unit_key(one["unit"]) != unit_key(two["unit"]):
        return [*lines, seg(words["cannot_compare"], at_a)], result, "unavailable"
    x, y = Decimal(one["value"]), Decimal(two["value"])
    with localcontext() as ctx:
        ctx.prec = 100
        gap = abs(x - y)
    result.update(difference=show(gap), unit=one["unit"])
    if gap == 0:
        result["higher"] = None
        return [*lines, seg(words["equal"], at_a)], result, None
    high, low, at = (na, nb, at_a) if x > y else (nb, na, at_b)
    result["higher"] = "a" if x > y else "b"
    amount = fill(words["points"], d=show(gap)) if one["unit"] == "%" else with_unit(gap, one["unit"])
    return [*lines, seg(fill(words["more_than"], a=high, b=low, d=amount), at)], result, None


# ---- finding ----

def names(item: dict) -> list[str]:
    found = []
    for key in ("label", "printed"):
        text = item.get(key) or ""
        found.append(fold(text))
        if "numeric" in item:
            found.append(fold(UNIT_IN_LABEL.sub("", text)))
    return [n for n in dict.fromkeys(found) if n]


def find(items: list[dict], query: object) -> list[int]:
    wanted = fold(query)
    if not wanted:
        return []
    exact = [i for i, item in enumerate(items) if wanted in names(item)]
    if exact or len(wanted) < 2:
        return exact
    return [i for i, item in enumerate(items) if any(wanted in n for n in names(item))]


def index_of(items: list[dict], item_id: object) -> int | None:
    return next((i for i, item in enumerate(items) if item["id"] == item_id), None)


# ---- actions ----

def act_table(table: dict, cursor: dict, action: str, args: dict | None = None) -> tuple[dict, dict]:
    """Run one table action. Returns (new_cursor, response), in the same shape as the diagram explorer."""
    args = args if isinstance(args, dict) else {}
    words, shared = words_of(table), phrases(table)
    rows, columns = table["rows"], table["columns"]
    cursor = {
        "rowId": cursor.get("rowId") if index_of(rows, cursor.get("rowId")) is not None else None,
        "columnId": cursor.get("columnId") if index_of(columns, cursor.get("columnId")) is not None else None,
        "history": [h for h in (cursor.get("history") or []) if isinstance(h, dict)][-MAX_HISTORY:],
        "lastAction": cursor.get("lastAction"),
        "lastSpoken": cursor.get("lastSpoken") or "",
        "lastSegments": list(cursor.get("lastSegments") or []),
    }
    action = clip(action, 40)
    r0, c0 = index_of(rows, cursor["rowId"]), index_of(columns, cursor["columnId"])
    here = spot(rows[r0] if r0 is not None else None, columns[c0] if c0 is not None else None)

    def reply(ok: bool, segments: list[dict], extra: dict | None = None, error: str | None = None):
        payload = {
            "ok": ok,
            "spokenText": " ".join(s["text"] for s in segments),
            "segments": segments,
            "cursor": cursor,
            "result": extra or {},
            "sourceRefs": [{"page": table["source"]["page"], "partIndex": table["source"]["partIndex"], "title": table["title"]}],
        }
        if error:
            payload["errorCode"] = error
        return cursor, payload

    def refuse(key: str, error: str, extra: dict | None = None, **values):
        text = fill(words.get(key) or shared[key], **values)
        return reply(False, [seg(text, here)], extra, error)

    def done(segments: list[dict], extra: dict, r: int | None, c: int | None):
        row_id = rows[r]["id"] if r is not None else None
        col_id = columns[c]["id"] if c is not None else None
        if (row_id, col_id) != (cursor["rowId"], cursor["columnId"]) and cursor["lastAction"] is not None:
            cursor["history"] = [*cursor["history"], {"rowId": cursor["rowId"], "columnId": cursor["columnId"]}][-MAX_HISTORY:]
        cursor.update(rowId=row_id, columnId=col_id, lastAction=action, lastSegments=segments,
                      lastSpoken=" ".join(s["text"] for s in segments))
        return reply(True, segments, extra)

    def choices(items: list[dict], found: list[int], key: str) -> list[dict]:
        return [{"id": items[i]["id"], "label": items[i]["label"], "action": action, "args": {**args, key: items[i]["id"]}} for i in found[:8]]

    def ask(items: list[dict], found: list[int], key: str, phrase: str):
        options = choices(items, found, key)
        return refuse(phrase, "ambiguous", {"choices": options}, list=speak_list(table, [o["label"] for o in options]))

    def pick(kind: str, id_key: str | None = None, query_key: str | None = None, fallback: int | None = None):
        items = rows if kind == "row" else columns
        id_key = id_key or f"{kind}Id"
        query_key = query_key or kind
        if args.get(id_key):
            i = index_of(items, args[id_key])
            return (i, None) if i is not None else (None, refuse("not_found", "unknown_id"))
        if args.get(query_key):
            found = find(items, args[query_key])
            if len(found) == 1:
                return found[0], None
            if found:
                return None, ask(items, found, id_key, "ambiguous")
            return None, refuse("not_found", "unknown_id")
        return fallback, None

    def metric():
        c, problem = pick("column")
        if problem or c is not None:
            return c, problem
        numeric = [i for i, col in enumerate(columns) if col["numeric"]]
        if not numeric:
            return None, refuse("no_numbers", "unavailable")
        if c0 in numeric:
            return c0, None
        if len(numeric) == 1:
            return numeric[0], None
        return None, ask(columns, numeric, "columnId", "choose_column")

    def offset() -> int:
        value = args.get("offset", 0)
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0

    def paged(lines: list[dict], items: list[dict], extra: dict) -> tuple[list[dict], dict]:
        start = offset()
        part = items[start:start + PAGE_SIZE]
        rest = len(items) - start - len(part)
        lines = [*lines, *part]
        if rest > 0:
            lines.append(seg(fill(words["rest"], count=rest)))
            extra = {**extra, "choices": [{"id": "more", "label": "More", "action": action, "args": {**args, "offset": start + PAGE_SIZE}}]}
        return lines, extra

    if action not in TABLE_ACTIONS:
        return refuse("unknown_action", "unknown_action")

    if action == "overview":
        extra = {"title": table["title"], "rows": len(rows), "columns": len(columns), "limitations": table["limitations"]}
        return done([seg(line) for line in overview_lines(table)], extra, None, None)

    if action in ("list_columns", "list_rows"):
        items = columns if action == "list_columns" else rows
        start = offset()
        shown = items[start:start + LISTED]
        key = "columns" if action == "list_columns" else "rows"
        labels = [item["label"] for item in shown]
        rest = len(items) - start - len(shown)
        text = fill(words["more_items"], list=", ".join(labels), count=rest) if rest > 0 else speak_list(table, labels)
        extra = {"items": [{"id": i["id"], "label": i["label"]} for i in shown], "count": len(items)}
        if rest > 0:
            extra["choices"] = [{"id": "more", "label": "More", "action": action, "args": {"offset": start + LISTED}}]
        return done([seg(fill(words[key], list=text))], extra, r0, c0)

    if action in ("select_cell", "explain_cell"):
        r, problem = pick("row", fallback=r0)
        if problem:
            return problem
        c, problem = pick("column", fallback=c0)
        if problem:
            return problem
        if r is None and c is None:
            return refuse("select_first", "invalid_args")
        if r is None:
            return ask(rows, list(range(len(rows))), "rowId", "choose_row")
        if c is None:
            c = next((i for i, col in enumerate(columns) if col["numeric"]), 0)
        row, column, cell = rows[r], columns[c], rows[r]["cells"][c]
        lines = [seg(cell_line(table, r, c), spot(row, column))]
        extra = {"rowId": row["id"], "columnId": column["id"], "row": row["label"], "column": column["label"], "cell": cell}
        if action == "explain_cell" and column["numeric"] and cell["status"] == "valid" and not row["total"]:
            found, _, _, why = numbers_in(table, c)
            if not why and len(found) > 1:
                mine = Decimal(cell["value"])
                rank = 1 + sum(v > mine for _, v in found)
                extra["rank"] = rank
                lines.append(seg(fill(words["rank"], n=rank, count=len(found)), spot(row, column)))
                for operation in ("max", "min"):
                    said, found_extreme, _ = aggregate(table, c, operation)
                    if row["id"] not in found_extreme["rowIds"]:
                        lines.append(said[0])
        return done(lines, extra, r, c)

    if action == "move_cell":
        axis, delta = args.get("axis", "row"), args.get("delta", 1)
        if isinstance(delta, str) and delta.strip() in ("1", "-1", "+1"):
            delta = int(delta)
        if axis not in ("row", "column") or delta not in (1, -1) or isinstance(delta, bool):
            return refuse("not_found", "invalid_args")
        if r0 is None or c0 is None:
            r, c = r0 or 0, c0 or 0
        elif axis == "row":
            r, c = r0 + delta, c0
            if not 0 <= r < len(rows):
                return refuse("first_row" if r < 0 else "last_row", "out_of_bounds")
        else:
            r, c = r0, c0 + delta
            if not 0 <= c < len(columns):
                return refuse("first_column" if c < 0 else "last_column", "out_of_bounds")
        return done([seg(cell_line(table, r, c), spot(rows[r], columns[c]))],
                    {"rowId": rows[r]["id"], "columnId": columns[c]["id"], "cell": rows[r]["cells"][c]}, r, c)

    if action == "read_row":
        r, problem = pick("row", fallback=r0)
        if problem:
            return problem
        if r is None:
            return refuse("select_first", "invalid_args")
        row = rows[r]
        intro = [seg(fill(words["row_intro"], n=r + 1, count=len(rows), row=row["label"]), spot(row))]
        items = [seg(pair(table, col["label"], row["cells"][c]), spot(row, col))
                 for c, col in enumerate(columns) if not (c == 0 and row["printed"])]
        lines, extra = paged(intro, items, {"rowId": row["id"], "cells": row["cells"]})
        return done(lines, extra, r, c0 if c0 is not None else 0)

    if action == "read_column":
        c, problem = pick("column", fallback=c0)
        if problem:
            return problem
        if c is None:
            return refuse("select_first", "invalid_args")
        column = columns[c]
        intro = [seg(fill(words["column_intro"], n=c + 1, count=len(columns), column=column["label"]), spot(None, column))]
        if c == 0 and table["rowLabels"]:
            items = [seg(sentence(table, value_of(table, row["cells"][0])), spot(row, column)) for row in rows]
        else:
            items = [seg(pair(table, row["label"], row["cells"][c]), spot(row, column)) for row in rows]
        lines, extra = paged(intro, items, {"columnId": column["id"]})
        return done(lines, extra, r0 if r0 is not None else 0, c)

    if action in ("compare_cells", "compare_rows"):
        if action == "compare_rows":
            c, problem = metric()
            if problem:
                return problem
            ca = cb = c
        else:
            ca, problem = pick("column", fallback=c0)
            if problem:
                return problem
            cb, problem = pick("column", "otherColumnId", "otherColumn", ca)
            if problem:
                return problem
        ra, problem = pick("row", fallback=r0)
        if problem:
            return problem
        rb, problem = pick("row", "otherRowId", "otherRow", ra if action == "compare_cells" and cb != ca else None)
        if problem:
            return problem
        if ra is None or ca is None:
            return refuse("select_first", "invalid_args")
        if rb is None:
            return ask(rows, [i for i in range(len(rows)) if i != ra], "otherRowId", "choose_row")
        lines, extra, error = compare(table, (ra, ca), (rb, cb))
        if error:
            return reply(False, lines, extra, error)
        return done(lines, extra, ra, ca)

    if action == "aggregate":
        operation = str(args.get("operation") or "max").lower()
        operation = {"highest": "max", "lowest": "min", "total": "sum", "average": "mean", "avg": "mean"}.get(operation, operation)
        if operation not in OPERATIONS:
            return refuse("unknown_action", "invalid_args")
        if operation == "count":
            c, problem = pick("column", fallback=c0)
            if problem:
                return problem
            if c is None:
                return ask(columns, list(range(len(columns))), "columnId", "choose_column")
        else:
            c, problem = metric()
            if problem:
                return problem
        chosen = None
        if args.get("rowIds") is not None:
            wanted = args["rowIds"]
            if not isinstance(wanted, list) or not wanted:
                return refuse("not_found", "invalid_args")
            chosen = [index_of(rows, w) for w in dict.fromkeys(map(str, wanted))]
            if None in chosen:
                return refuse("not_found", "unknown_id")
        lines, extra, error = aggregate(table, c, operation, chosen)
        if error:
            return reply(False, lines, extra, error)
        r = index_of(rows, extra["rowIds"][0]) if extra.get("rowIds") else (r0 if r0 is not None else 0)
        return done(lines, extra, r, c)

    if action == "summary":
        numeric = [i for i, col in enumerate(columns) if col["numeric"]]
        if not numeric:
            return done([seg(line) for line in overview_lines(table)] + [seg(words["no_numbers"])], {"columns": []}, r0, c0)
        lines, found = [], []
        for c in numeric[:4]:
            for operation in ("max", "min"):
                said, extra, error = aggregate(table, c, operation)
                lines.append(said[0])
                if error:
                    break
                found.append(extra)
        return done(lines, {"columns": found}, r0, c0)

    if action == "back":
        history = list(cursor["history"])
        if not history:
            return refuse("nothing_back", "out_of_bounds")
        previous = history.pop()
        r, c = index_of(rows, previous.get("rowId")), index_of(columns, previous.get("columnId"))
        at = spot(rows[r], columns[c]) if r is not None and c is not None else None
        lines = [seg(shared["back"], at), seg(cell_line(table, r, c), at) if at else seg(overview_lines(table)[0])]
        cursor.update(history=history, rowId=rows[r]["id"] if r is not None else None,
                      columnId=columns[c]["id"] if c is not None else None, lastAction="back",
                      lastSegments=lines, lastSpoken=" ".join(s["text"] for s in lines))
        return reply(True, lines)

    lines = cursor["lastSegments"] or [seg(line) for line in overview_lines(table)]
    return reply(True, lines)


# ---- spoken commands ----

SAY = {
    "repeat": ["repeat", "again", "दोहरा", "फिर से", "दोबारा", "আবার"],
    "back": ["go back", "back", "वापस", "ফিরে"],
    "overview": ["overview", "whole table", "पूरी तालिका"],
    "summary": ["summary", "summarise", "summarize", "सारांश", "সারাংশ"],
    "compare": ["compare", "comparison", "difference", "versus", "vs", "तुलना", "अंतर", "তুলনা"],
    "max": ["highest", "maximum", "max", "largest", "biggest", "greatest", "सबसे अधिक", "सबसे ज़्यादा", "सबसे ज्यादा", "अधिकतम", "সর্বোচ্চ", "সবচেয়ে বেশি"],
    "min": ["lowest", "minimum", "min", "smallest", "least", "सबसे कम", "न्यूनतम", "সর্বনিম্ন", "সবচেয়ে কম"],
    "sum": ["sum", "total", "योग", "जोड़", "মোট"],
    "mean": ["average", "mean", "औसत", "গড়"],
    "count": ["how many", "count", "कितने", "কতগুলো"],
    "next": ["next", "down", "right", "अगली", "अगला", "आगे", "পরের", "পরবর্তী"],
    "previous": ["previous", "up", "left", "पिछली", "पिछला", "আগের"],
    "column": ["column", "columns", "स्तंभ", "कॉलम", "কলাম", "স্তম্ভ"],
    "row": ["row", "rows", "पंक्ति", "सारी", "সারি"],
    "explain": ["explain", "describe", "समझा", "ব্যাখ্যা"],
    "list": ["list", "all", "सूची", "सभी", "তালিকা"],
}


def named_in(items: list[dict], text: str) -> list[int]:
    """Items named in a sentence, in the order they are said."""
    padded = f" {text} "
    hits = []
    for i, item in enumerate(items):
        for name in names(item):
            if len(name) < 2 and not name.isdigit():
                continue
            at = padded.find(f" {name} ")
            if at >= 0:
                hits.append((at, -len(name), i))
                break
    hits.sort()
    kept, end = [], -1
    for at, size, i in hits:
        if at >= end:
            kept.append(i)
            end = at - size
    return kept


def interpret_table(table: dict, said: str) -> tuple[str, dict] | None:
    text = fold(ascii_digits(said or ""))
    if not text:
        return None
    padded = f" {text} "
    has = lambda key: any((f" {fold(w)} " in padded) if w.isascii() else fold(w) in text for w in SAY[key])
    rows, columns = table["rows"], table["columns"]
    r_hits, c_hits = named_in(rows, text), named_in(columns, text)
    for word, items, hits in (("row", rows, r_hits), ("column", columns, c_hits)):
        number = re.search(rf"\b{word} (\d+)\b", text)
        if number and 0 < int(number[1]) <= len(items):
            hits[:] = [int(number[1]) - 1]
    c_hits = [c for c in c_hits if not any(fold(columns[c]["label"]) == fold(rows[r]["label"]) for r in r_hits)]
    row = {"rowId": rows[r_hits[0]]["id"]} if r_hits else {}
    col = {"columnId": columns[c_hits[0]]["id"]} if c_hits else {}

    if has("compare"):
        numeric = [c for c in c_hits if columns[c]["numeric"]]
        if len(r_hits) >= 2 and numeric:
            col = {"columnId": columns[numeric[0]]["id"]}
        if len(r_hits) >= 2:
            return "compare_rows", {**row, "otherRowId": rows[r_hits[1]]["id"], **col}
        if len(c_hits) >= 2:
            return "compare_cells", {**row, **col, "otherColumnId": columns[c_hits[1]]["id"]}
        if r_hits:
            return "compare_rows", {"otherRowId": row["rowId"], **col}
        return "compare_rows", col
    if has("count") and not col and (has("row") or has("column")):
        return "overview", {}
    for operation in OPERATIONS:
        if has(operation):
            if operation == "sum" and r_hits and rows[r_hits[0]]["total"]:
                break
            if operation != "count":
                numeric = [c for c in c_hits if columns[c]["numeric"]]
                col = {"columnId": columns[numeric[0]]["id"]} if numeric else {}
            return "aggregate", {"operation": operation, **col}
    if has("summary"):
        return "summary", {}
    if has("overview"):
        return "overview", {}
    if has("repeat"):
        return "repeat", {}
    if has("list") and not row and not col:
        if has("column"):
            return "list_columns", {}
        if has("row"):
            return "list_rows", {}
    if (has("next") or has("previous")) and not (row or col):
        axis = "column" if has("column") or " left " in padded or " right " in padded else "row"
        return "move_cell", {"axis": axis, "delta": 1 if has("next") else -1}
    if has("back"):
        return "back", {}
    if has("explain"):
        return "explain_cell", {**row, **col}
    if row and col:
        return "select_cell", {**row, **col}
    if row:
        return "read_row", row
    if col:
        return "read_column", col
    if has("column"):
        return "read_column", {}
    if has("row"):
        return "read_row", {}
    return None


def table_segments(table: dict) -> list[str]:
    """The lines a student most often hears in this table, for recording sample audio."""
    start = fresh_table_cursor()
    lines = overview_lines(table)

    def run(action: str, args: dict, cursor: dict = start) -> None:
        lines.extend(s["text"] for s in act_table(table, cursor, action, args)[1]["segments"])

    for row in table["rows"]:
        run("read_row", {"rowId": row["id"]})
        for column in table["columns"]:
            run("explain_cell", {"rowId": row["id"], "columnId": column["id"]})
    for column in table["columns"]:
        run("read_column", {"columnId": column["id"]})
        if column["numeric"]:
            for operation in OPERATIONS:
                run("aggregate", {"operation": operation, "columnId": column["id"]})
    run("summary", {})
    words = words_of(table)
    lines += [words[k] for k in ("first_row", "last_row", "first_column", "last_column", "select_first", "equal", "unclear")]
    lines += [phrases(table)[k] for k in ("back", "nothing_back")]
    return list(dict.fromkeys(lines))
