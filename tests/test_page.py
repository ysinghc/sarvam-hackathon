import base64
import io
import json

import httpx
import pytest
from PIL import Image

from drishya.page import (
    BARE, Part, answer, boxed_text, cut_out, join_pictures, language_of, pieces, say_rows, table_rows, to_parts, translate,
    translate_rows, with_terms,
)
from drishya.sarvam import Sarvam


class Translator:
    """Stands in for Sarvam: 105B gives these replies in turn, and Sarvam Translate always the same one."""

    def __init__(self, *replies):
        self.replies = list(replies)

    def think(self, prompt, quick=False):
        return self.replies.pop(0)

    def translate(self, text, source, target):
        return "बैकअप"


def block(tag, text, order, box=(0.1, 0.1, 0.9, 0.2)):
    return {"layout_tag": tag, "text": text, "reading_order": order, "bbox_norm": list(box)}


def test_blocks_are_read_in_order_without_page_numbers():
    blocks = [block("paragraph", "Second.", 2), block("page-number", "42", 3), block("section-title", "First", 1)]
    assert [(p.kind, p.text) for p in to_parts(blocks)] == [("heading", "First"), ("text", "Second.")]


def test_a_caption_joins_the_nearest_picture():
    parts = to_parts([
        block("diagram", "", 1, (0.1, 0.1, 0.9, 0.3)),
        block("diagram", "", 2, (0.1, 0.6, 0.9, 0.8)),
        block("image-caption", "Fig. 2 A lens", 3, (0.1, 0.81, 0.9, 0.84)),
    ])
    assert [p.text for p in parts] == ["", "Fig. 2 A lens"]


@pytest.mark.parametrize("text, bare", [("", True), ("(a)", True), ("(a) (b)", True), ("A leaf", False), ("Figure 2", False), ("पत्ती", False)])
def test_bare_captions(text, bare):
    assert bool(BARE.fullmatch(text)) is bare


def test_pictures_side_by_side_become_one():
    left, right = Part("picture", "(a)", [0.1, 0.1, 0.4, 0.3]), Part("picture", "(b) Two rays", [0.5, 0.1, 0.9, 0.3])
    below = Part("picture", "Another", [0.1, 0.5, 0.9, 0.7])
    joined = join_pictures([left, right, below])
    assert [p.text for p in joined] == ["(a) (b) Two rays", "Another"]
    assert joined[0].box == [0.1, 0.1, 0.9, 0.3]


def test_pictures_with_their_own_captions_stay_apart():
    one, two = Part("picture", "A leaf", [0.1, 0.1, 0.4, 0.3]), Part("picture", "A root", [0.5, 0.1, 0.9, 0.3])
    assert len(join_pictures([one, two])) == 2


def test_one_caption_for_two_pictures_side_by_side():
    left, right = Part("picture", "Fig. 3 (a) In. (b) Out.", [0.1, 0.1, 0.4, 0.3]), Part("picture", "", [0.5, 0.1, 0.9, 0.3])
    assert [p.text for p in join_pictures([left, right])] == ["Fig. 3 (a) In. (b) Out."]


def test_an_equation_number_joins_its_formula():
    parts = to_parts([block("formula", "$n_1 = n_2$", 1), block("formula", "$25.7$", 2)])
    assert [p.spoken for p in parts] == ["n₁ = n₂ (25.7)"]


def test_every_value_of_a_table_is_read_with_its_heading():
    rows = table_rows("<table><tr><th>Metal</th><th>Density</th></tr><tr><td>Iron</td><td>7.87</td></tr></table>")
    assert say_rows(rows) == ["Metal: Iron; Density: 7.87."]


def test_a_cell_over_two_rows_is_repeated():
    rows = table_rows('<tr><td rowspan="2">Acids</td><td>HCl</td></tr><tr><td>HNO3</td></tr>')
    assert rows == [["Acids", "HCl"], ["Acids", "HNO3"]]


def test_a_box_around_text_is_not_a_table():
    assert boxed_text([["1.", "How will you test it?"], ["2.", "Why?"]]) == ["1. How will you test it?", "2. Why?"]
    assert boxed_text([["Metal", "Density", "Use"], ["Iron", "7.87", "Tools"]]) == []


def test_language_comes_from_the_script():
    assert language_of("पौधे की पत्ती", "mr-IN") == "mr-IN"
    assert language_of("பச்சை இலை", "hi-IN") == "ta-IN"
    assert language_of("A green leaf", "hi-IN") == "en-IN"


def test_pieces_keep_all_the_words():
    text = "One sentence. " + "word " * 200
    assert "".join("".join(pieces(text)).split()) == "".join(text.split())
    assert all(len(piece) <= 450 for piece in pieces(text))


def test_a_translation_that_loses_a_number_is_not_used():
    good = "काँच का घनत्व 2.5 है और बर्फ का 0.9 है।"
    text = "Glass has a density of 2.5 and ice 0.9."
    assert translate(Translator("काँच का घनत्व 2.5 है।", good), text, "", "en-IN", "hi-IN") == good
    assert translate(Translator("काँच।", "काँच।", "काँच।"), text, "", "en-IN", "hi-IN") == "बैकअप"


def test_digits_of_another_script_are_the_same_number():
    said = "কাঁচের ঘনত্ব ২.৫ এবং বরফের ০.৯।"
    assert translate(Translator(said), "Glass has a density of 2.5 and ice 0.9.", "", "en-IN", "bn-IN") == said


def test_numbers_and_symbols_of_a_table_are_never_sent_away():
    rows = [["Medium", "n"], ["Ice", "1.309"], ["Water", "1.333"]]
    said = translate_rows(Translator("1. माध्यम\n2. बर्फ\n3. जल"), rows, "", "", "en-IN", "hi-IN")
    assert said == [["माध्यम", "n"], ["बर्फ", "1.309"], ["जल", "1.333"]]


def test_ornaments_are_not_described():
    assert to_parts([block("image", "", 1, (0.1, 0.1, 0.15, 0.14))]) == []


def test_terms_come_before_the_page():
    reply = "| Mitosis | समसूत्रण |\n| G₁ phase | जी1 |\n| नाभिक | नाभिक |\n| Cell | cell |"
    page = with_terms(Translator(reply, reply), "Mitosis: a cell divides. G₁ phase", "en-IN", "hi-IN")
    assert page == "Terms in Hindi:\nmitosis = समसूत्रण\n\nMitosis: a cell divides. G₁ phase"


def test_formulas_are_kept_when_a_line_is_translated():
    text = "Test tube B: NaHCO₃ + HCl → NaCl + H₂O + CO₂"
    said = "परखनली B: NaHCO₃ + HCl → NaCl + H₂O + CO₂"
    assert translate(Translator(said), text, "", "en-IN", "hi-IN") == said


def test_a_question_comes_with_each_picture_cut_out_of_the_page():
    images = []

    def handler(request):
        for item in json.loads(request.content)["messages"][1]["content"][1:]:
            images.append(Image.open(io.BytesIO(base64.b64decode(item["image_url"]["url"].split(",")[1]))))
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"answer": "On the right."}'}}]})

    page, box = Image.new("RGB", (1000, 1400), "white"), [0.5, 0.1, 0.9, 0.3]
    page.paste("red", (500, 140, 900, 420))
    sarvam = Sarvam("test-key", transport=httpx.MockTransport(handler))
    assert answer(sarvam, page, [box], "text", "", [], "Where is the sun?", "en-IN") == "On the right."
    whole, picture = images
    assert whole.size == (1600, 2240) and picture.size == cut_out(page, box).size
    assert picture.getpixel((picture.width // 2, picture.height // 2))[1] < 40  # red, so it is the picture
