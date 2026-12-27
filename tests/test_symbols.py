import pytest

from drishya.symbols import flat, sayable


@pytest.mark.parametrize(
    "printed, said",
    [
        ("Take H₂SO₄ and NaOH.", "Take H 2 S O 4 and N A O H."),
        ("Ca(OH)₂", "C A, bracket O H bracket closed 2"),
        (r"$\text{Zn(s)} + 2\text{HCl(aq)} \rightarrow \text{ZnCl}_2$", "Zn, solid, plus 2 H C L, aqueous, gives Z N C L 2"),
        ("Cu²⁺", "Cu 2 plus"),
        (r"$\frac{1}{v} + \frac{1}{u} = \frac{1}{f}$", "1 by v plus 1 by u equals 1 by f"),
        ("कोण 45° है और x² = 25", "कोण 45 degree है और x square equals 25"),
        ("तापमान 37°C है।", "तापमान 37 degree Celsius है।"),
        ("The capital of India is ____.", "The capital of India is blank."),
        (r"$1.6 \times 10^{-19}$", "1.6 times 10 to the power minus 19"),
        (r"$\lim_{x \to 0} x$", "limit, as x goes to 0, of x"),
        (r"$\unknowncommand x$", "unknowncommand x"),
    ],
)
def test_symbols_become_words(printed, said):
    assert sayable(printed) == said


@pytest.mark.parametrize("text", ["McDonald and India, 3-4 people and/or 2/3 cup (see page 4).", "Dr. Bose's PhD", "यह ठीक है।", "In 2024, CO and US.", ""])
def test_ordinary_text_is_not_changed(text):
    assert sayable(text) == text


def test_latex_is_shown_as_ordinary_signs():
    assert flat(r"$x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}$") == "x = (-b ± √(b² - 4ac))/2a"
    assert flat(r"$\text{Na}_2\text{CO}_3$") == "Na₂CO₃"


def test_footnote_numbers_are_not_read():
    assert sayable("जल स्थिर रहता है[2]।") == "जल स्थिर रहता है।"
    assert sayable("x = [3]").endswith("[3]")


def test_only_the_name_of_a_web_address_is_read():
    assert sayable("Watch https://openstax.org/l/cyc (http://openstaxcollege.org/l/cyc)") == "Watch openstax.org"
