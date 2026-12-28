import json
import re
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from drishya.explorer import GraphError
from drishya.explorer_api import STORE, clip_name, sample_clips
from drishya.page import pieces, say_rows, table_rows
from drishya.server import app
from drishya.table_explorer import (
    MAX_ROWS, TABLE_PHRASES, act_table, add_spoken, fresh_table_cursor, interpret_table, parse_number, parse_table_model,
    sample_table, table_segments,
)

client = TestClient(app)
ROOT = Path(__file__).parent.parent


def html(rows, head=True):
    out = []
    for i, row in enumerate(rows):
        tag = "th" if head and i == 0 else "td"
        out.append("<tr>" + "".join(f"<{tag}>{cell}</{tag}>" for cell in row) + "</tr>")
    return "<table>" + "".join(out) + "</table>"


MARKS = html([
    ["Student", "Physics (marks)", "Chemistry (marks)", "Attendance"],
    ["Aman", "86", "70", "90%"],
    ["Simran", "91", "70", "95.5%"],
    ["Ravi", "", "64", "80%"],
])


def run(table, action, args=None, cursor=None):
    return act_table(table, cursor or fresh_table_cursor(), action, args or {})


@pytest.mark.parametrize("raw,value,unit", [
    ("86", "86", ""), ("-3.5", "-3.5", ""), ("1,23,456", "123456", ""), ("12,345.6", "12345.6", ""),
    ("45%", "45", "%"), ("₹1,200", "1200", "₹"), ("7.87 g/cm³", "7.87", "g/cm³"), ("३२", "32", ""),
    ("3 × 10^8", "300000000", ""), ("25°C", "25", "°C"),
])
def test_numbers_are_read_exactly(raw, value, unit):
    assert parse_number(raw) == (Decimal(value), unit)


@pytest.mark.parametrize("raw", ["", "Iron", "10-20", "10 to 20", "1,2,3", "H2O", "2nd", "12:30"])
def test_other_text_is_not_a_number(raw):
    assert parse_number(raw) is None


def test_structure_keeps_raw_values_units_and_gaps():
    table = parse_table_model("<caption>Student marks</caption>" + MARKS)
    assert table["caption"] == "Student marks"
    assert [c["label"] for c in table["columns"]][1] == "Physics (marks)"
    assert table["columns"][1]["unit"] == "marks" and table["columns"][1]["numeric"]
    assert table["rows"][0]["label"] == "Aman"
    assert table["rows"][0]["cells"][1] == {"columnId": "c2", "raw": "86", "status": "valid", "value": "86", "unit": "marks"}
    assert table["rows"][2]["cells"][1]["status"] == "missing"


def test_merged_headers_and_spans_are_kept():
    table = parse_table_model(
        '<table><tr><th rowspan="2">City</th><th colspan="2">Rain</th></tr><tr><th>June</th><th>July</th></tr>'
        '<tr><td>Pune</td><td>120</td><td>200</td></tr><tr><td>Agra</td><td colspan="2">50</td></tr></table>'
    )
    assert [c["label"] for c in table["columns"]] == ["City", "Rain, June", "Rain, July"]
    assert table["headers"][0][1]["colspan"] == 2
    assert table["rows"][1]["cells"][2]["span"] == {"row": 1, "col": 1, "rowspan": 1, "colspan": 2}
    _, reply = run(table, "aggregate", {"columnId": "c2", "operation": "sum"})
    assert not reply["ok"] and "merged" in reply["spokenText"]


def test_headless_layout_and_broken_tables():
    table = parse_table_model(html([["1", "2", "3"], ["4", "5", "6"]], head=False))
    assert table["columns"][0]["label"] == "Column 1" and table["limitations"]
    with pytest.raises(GraphError):
        parse_table_model(html([["1.", "How will you test it?"], ["2.", "Why?"]], head=False))
    with pytest.raises(GraphError):
        parse_table_model("<p>nothing</p>")
    broken = parse_table_model("<table><tr><th>Metal<th>Density<tr><td>Iron<td>7.87<tr><td>Gold<td>19.3")
    assert broken["rows"][1]["cells"][1]["value"] == "19.3"
    assert "<script" not in json.dumps(parse_table_model(MARKS.replace("Aman", "Aman<script>x()</script>")))


def test_large_tables_are_cut_and_say_so():
    table = parse_table_model(html([["Name", "Value"]] + [[f"Item {i}", str(i)] for i in range(MAX_ROWS + 5)]))
    assert len(table["rows"]) == MAX_ROWS and table["limitations"]


def test_navigation_never_wraps_and_goes_back():
    table = parse_table_model(MARKS)
    cursor, reply = run(table, "select_cell", {"row": "Aman", "column": "Physics"})
    assert "Aman, Physics (marks): 86" in reply["spokenText"]
    cursor, reply = run(table, "move_cell", {"axis": "row", "delta": -1}, cursor)
    assert reply["errorCode"] == "out_of_bounds"
    cursor, _ = run(table, "move_cell", {"axis": "row", "delta": 1}, cursor)
    assert cursor["rowId"] == "r2"
    cursor, _ = run(table, "back", {}, cursor)
    assert cursor["rowId"] == "r1"
    _, reply = run(table, "repeat", {}, cursor)
    assert "Aman" in reply["spokenText"]
    _, reply = run(table, "move_cell", {"axis": "row", "delta": 5}, cursor)
    assert reply["errorCode"] == "invalid_args"


def test_compare_and_aggregate_are_exact():
    table = parse_table_model(MARKS)
    _, reply = run(table, "compare_rows", {"row": "Aman", "otherRow": "Simran", "column": "Physics"})
    assert reply["result"]["difference"] == "5" and reply["result"]["higher"] == "b"
    assert "Simran is 5 marks more than Aman" in reply["spokenText"]
    _, reply = run(table, "compare_rows", {"rowId": "r1", "otherRowId": "r2", "columnId": "c4"})
    assert "5.5 percentage points" in reply["spokenText"]
    _, reply = run(table, "compare_rows", {"rowId": "r1", "otherRowId": "r3", "columnId": "c2"})
    assert not reply["ok"]
    _, reply = run(table, "aggregate", {"columnId": "c3", "operation": "max"})
    assert reply["result"]["rowIds"] == ["r1", "r2"]
    _, reply = run(table, "aggregate", {"columnId": "c2", "operation": "sum"})
    assert reply["result"]["value"] == "177" and reply["result"]["excluded"] == ["Ravi"]
    _, reply = run(table, "aggregate", {"columnId": "c3", "operation": "mean", "rowIds": ["r1", "r3"]})
    assert reply["result"]["value"] == "67"
    _, reply = run(table, "aggregate", {"operation": "max"})
    assert reply["errorCode"] == "ambiguous" and reply["result"]["choices"][0]["action"] == "aggregate"
    _, reply = run(table, "aggregate", {"columnId": "c1", "operation": "sum"})
    assert not reply["ok"]


def test_decimals_units_and_totals():
    table = parse_table_model(html([["Item", "Cost", "Size"], ["Pen", "0.1", "2 cm"], ["Book", "0.2", "3 m"], ["Total", "0.3", ""]]))
    _, reply = run(table, "aggregate", {"columnId": "c2", "operation": "sum"})
    assert reply["result"]["value"] == "0.3" and reply["result"]["excluded"] == ["Total"]
    _, reply = run(table, "aggregate", {"columnId": "c3", "operation": "sum"})
    assert not reply["ok"] and "units" in reply["spokenText"]
    table = parse_table_model(html([["Item", "Cost"], ["Pen", "1"], ["Book", "1"], ["Bag", "2"]]))
    _, reply = run(table, "aggregate", {"columnId": "c2", "operation": "mean"})
    assert reply["result"]["value"] == "1.33" and reply["result"]["roundedTo"] == 2


def test_long_columns_are_paged():
    table = parse_table_model(html([["Name", "Value"]] + [[f"Item {i}", str(i * 2)] for i in range(30)]))
    cursor, reply = run(table, "read_column", {"columnId": "c2"})
    more = reply["result"]["choices"][0]
    _, reply = run(table, more["action"], more["args"], cursor)
    assert "Item 12: 24" in reply["spokenText"]


def test_spoken_commands():
    table = parse_table_model(MARKS)
    assert interpret_table(table, "Read Physics for Aman") == ("select_cell", {"rowId": "r1", "columnId": "c2"})
    assert interpret_table(table, "compare Aman and Simran in attendance") == ("compare_rows", {"rowId": "r1", "otherRowId": "r2", "columnId": "c4"})
    assert interpret_table(table, "which student has the highest attendance") == ("aggregate", {"operation": "max", "columnId": "c4"})
    assert interpret_table(table, "next column") == ("move_cell", {"axis": "column", "delta": 1})
    assert interpret_table(table, "list all rows") == ("list_rows", {})
    assert interpret_table(table, "banana") is None


def test_every_language_has_every_phrase():
    names = lambda text: set(re.findall(r"\{(\w+)\}", text))
    for language, words in TABLE_PHRASES.items():
        assert set(words) == set(TABLE_PHRASES["en-IN"]), language
        for key, text in words.items():
            assert names(text) == names(TABLE_PHRASES["en-IN"][key]), (language, key)


def test_sample_reuses_its_translation_and_has_audio():
    page = json.loads((ROOT / "samples/pages/speed-of-light/page.json").read_text(encoding="utf-8"))
    part = page["parts"][0]
    name, table = sample_table("samples/pages/speed-of-light", 0)
    assert name == "speed-of-light" and table["columns"][0]["label"] == "মাধ্যম"
    assert table["rows"][0]["cells"][1]["raw"] == "1.52"
    again = add_spoken(parse_table_model(part["text"], {}, "bn-IN"), part["text"], "\n".join(pieces(part["spoken"])))
    assert again["rows"][0]["label"] == table["rows"][0]["label"]
    assert say_rows(table_rows(part["text"]))[0] == "Medium: Glass, crown; n: 1.52."
    recorded = sample_clips()
    assert all(clip_name(table["language"], line) in recorded for line in table_segments(table))


def test_table_api():
    STORE.explorers.clear()
    STORE.by_hash.clear()
    created = client.post("/api/explorers", data={"kind": "table", "table": MARKS, "language": "en-IN", "caption": "Marks"})
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["kind"] == "table" and body["artifact"]["title"] == "Marks"
    path = f"/api/explorers/{body['explorerId']}/actions"
    reply = client.post(path, json={"action": "aggregate", "args": {"columnId": "c2", "operation": "max"}, "expectedRevision": body["revision"]}).json()
    assert reply["result"]["value"] == "91" and reply["pieces"][0]["audio"].startswith("/api/explorers/speech")
    STORE.explorers.clear()
    STORE.by_hash.clear()
    later = client.post(path, json={"action": "move_cell", "args": {"axis": "row", "delta": 1}, "keep": body["keep"], "state": reply["state"]}).json()
    assert later["cursor"]["rowId"] == "r3"
    sample = client.post("/api/explorers", data={"kind": "table", "sample": "samples/pages/speed-of-light", "partIndex": "0"}).json()
    assert sample["source"]["sample"] == "speed-of-light" and sample["language"] == "bn-IN"


def test_table_engine_checks_its_secret_when_set(monkeypatch):
    monkeypatch.delenv("EXPLORER_SERVICE_SECRET", raising=False)
    assert client.post("/api/explorers/table-engine", json={"op": "build", "table": MARKS}).status_code == 200
    monkeypatch.setenv("EXPLORER_SERVICE_SECRET", "s3cret")
    headers = {"x-explorer-service": "s3cret"}
    assert client.post("/api/explorers/table-engine", json={"op": "build", "table": MARKS}, headers={"x-explorer-service": "no"}).status_code == 401
    made = client.post("/api/explorers/table-engine", json={"op": "build", "table": MARKS, "language": "en-IN"}, headers=headers).json()
    done = client.post("/api/explorers/table-engine", json={"op": "act", "artifact": made["artifact"], "cursor": made["cursor"], "action": "summary"}, headers=headers).json()
    assert done["response"]["ok"]
    heard = client.post("/api/explorers/table-engine", json={"op": "interpret", "artifact": made["artifact"], "said": "banana", "suggested": {"action": "read_row", "rowId": "r2", "columnId": "zz"}}, headers=headers).json()
    assert heard["command"] == ["read_row", {"rowId": "r2"}]
    assert client.post("/api/explorers/table-engine", json={"op": "act", "artifact": {"kind": "table"}}, headers=headers).status_code == 422
