"""Turn printed symbols into words before they are spoken.

Bulbul leaves out small raised and lowered numbers without a warning: H₂SO₄ came out as "HSO" and x² as "x". So code,
not a model, spells out every symbol. The words are the English ones that Indian classrooms use in any language.
"""

import re

LOW, HIGH = "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₙₓₐₑₒᵢⱼₖₘₚₜ", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿˣᵃᵉᵒⁱʲᵏᵐᵖᵗ"
PLAIN = "0123456789+-=()nxaeoijkmpt"
TO_LOW, TO_HIGH = str.maketrans(PLAIN, LOW), str.maketrans(PLAIN, HIGH)
FROM_LOW, FROM_HIGH = str.maketrans(LOW, PLAIN), str.maketrans(HIGH, PLAIN)

GREEK = {
    "α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon", "ϵ": "epsilon", "η": "eta", "θ": "theta",
    "κ": "kappa", "λ": "lambda", "μ": "mu", "ν": "nu", "ξ": "xi", "π": "pi", "ρ": "rho", "σ": "sigma", "τ": "tau",
    "φ": "phi", "ϕ": "phi", "χ": "chi", "ψ": "psi", "ω": "omega", "Γ": "gamma", "Δ": "delta", "Θ": "theta",
    "Λ": "lambda", "Σ": "sigma", "Φ": "phi", "Ψ": "psi", "Ω": "omega",
}  # fmt: skip
SIGNS = {
    "→": "gives", "⟶": "gives", "⇌": "gives, both ways,", "↔": "both ways", "↑": "", "↓": "", "×": "times",
    "·": "times", "⋅": "times", "÷": "divided by", "±": "plus or minus", "−": "minus", "≠": "is not equal to",
    "≈": "is about", "≤": "is less than or equal to", "≥": "is greater than or equal to", "<": "is less than",
    ">": "is greater than", "=": "equals", "+": "plus", "∝": "is proportional to", "∞": "infinity", "∠": "angle",
    "△": "triangle", "∥": "is parallel to", "⊥": "is perpendicular to", "∴": "therefore", "∵": "because",
    "∑": "sum of", "∫": "integral of", "∂": "partial", "∈": "is in", "∪": "union", "∩": "intersection",
    "√": "square root of", "′": "prime", "%": "percent",
}  # fmt: skip
COMMANDS = {
    "rightarrow": "→", "longrightarrow": "→", "to": "→", "rightleftharpoons": "⇌", "leftrightarrow": "↔",
    "uparrow": "↑", "downarrow": "↓", "times": "×", "cdot": "·", "div": "÷", "pm": "±", "neq": "≠", "ne": "≠",
    "approx": "≈", "simeq": "≈", "sim": "≈", "leq": "≤", "le": "≤", "geq": "≥", "ge": "≥", "lt": "<", "gt": ">",
    "propto": "∝", "infty": "∞", "angle": "∠", "triangle": "△", "parallel": "∥", "perp": "⊥", "therefore": "∴",
    "because": "∵", "sum": "∑", "int": "∫", "partial": "∂", "in": "∈", "cup": "∪", "cap": "∩", "circ": "°",
    "degree": "°", "prime": "′", "varphi": "φ", "varepsilon": "ε", "vartheta": "θ", "ldots": "…", "cdots": "…",
    "dots": "…", "quad": " ", "qquad": " ", "left": "", "right": "", "displaystyle": "", "limits": "", "big": "",
    "Big": "", "bigg": "", "lvert": "|", "rvert": "|", "hline": "",
    **{name: letter for letter, name in GREEK.items() if letter.islower()},
    **{name.capitalize(): letter for letter, name in GREEK.items() if letter.isupper()},
}  # fmt: skip
WORDS = {"sin", "cos", "tan", "cot", "sec", "csc", "log", "ln", "lim", "max", "min", "exp", "det", "gcd"}
FONTS = {"text", "mathrm", "mathbf", "mathit", "textbf", "textit", "operatorname", "boldsymbol", "mathsf", "ce", "vec",
         "overrightarrow", "bar", "overline", "hat", "underline", "boxed", "mbox", "textrm", "tag"}  # fmt: skip
STATES = {"s": "solid", "l": "liquid", "g": "gas", "aq": "aqueous"}


class Unknown(ValueError):
    """A formula that this file cannot read."""


def group(text: str, at: int) -> tuple[str, int]:
    """The {...} group, or the single sign, that starts at `at`, and where it ends."""
    while at < len(text) and text[at] == " ":
        at += 1
    if at >= len(text):
        return "", at
    if text[at] != "{":
        command = re.match(r"\\[A-Za-z]+", text[at:])
        end = at + (command.end() if command else 1)
        return text[at:end], end
    depth = 0
    for i in range(at, len(text)):
        depth += {"{": 1, "}": -1}.get(text[i], 0) if text[i - 1] != "\\" else 0
        if depth == 0:
            return text[at + 1 : i], i + 1
    raise Unknown("A bracket is not closed")


def many(text: str) -> bool:
    """True for more than one term, which needs brackets to stay clear."""
    return bool(re.search(r"[+−=×/·\s-]", text.strip()))


def bracket(text: str) -> str:
    return f"({text})" if many(text) and not re.fullmatch(r"\([^()]*\)", text) else text


def flat(latex: str) -> str:
    """LaTeX as one line of ordinary signs: \\frac{1}{v} becomes 1/v, and H_2 becomes H₂."""
    out, i = "", 0
    while i < len(latex):
        sign = latex[i]
        if sign == "\\":
            name = re.match(r"\\([A-Za-z]+)", latex[i:])
            if not name:
                out += {"\\": "\n", ",": " ", ";": " ", ":": " ", "!": "", " ": " "}.get(latex[i + 1 : i + 2], latex[i + 1 : i + 2])
                i += 2
                continue
            word, i = name[1], i + name.end()
            if word in ("frac", "dfrac", "tfrac"):
                top, i = group(latex, i)
                bottom, i = group(latex, i)
                out += f"{bracket(flat(top))}/{bracket(flat(bottom))}"
            elif word == "sqrt":
                power = re.match(r"\s*\[(.*?)\]", latex[i:])
                i += power.end() if power else 0
                inner, i = group(latex, i)
                out += (flat(power[1]).translate(TO_HIGH) if power else "") + f"√{bracket(flat(inner))}"
            elif word in ("xrightarrow", "overset", "stackrel"):
                over, i = group(latex, i)
                if word != "xrightarrow":
                    _, i = group(latex, i)
                out += f" →({flat(over)}) " if over.strip() else " → "
            elif word in FONTS:
                inner, i = group(latex, i)
                out += flat(inner)
            elif word in ("begin", "end"):
                kind, i = group(latex, i)
                if kind.strip("*") == "array" and word == "begin":
                    _, i = group(latex, i)
                out += "\n"
            elif word in COMMANDS:
                out += COMMANDS[word] if COMMANDS[word] in ("°", "′", "") else f" {COMMANDS[word]} "
            elif word in WORDS:
                out += f" {word} "
            else:
                raise Unknown(f"\\{word}")
        elif sign in "_^":
            inner, i = group(latex, i + 1)
            inner = flat(inner).strip()
            small = inner.translate(TO_LOW if sign == "_" else TO_HIGH)
            if inner in ("°", "′"):
                out += inner
            elif all(c in (LOW if sign == "_" else HIGH) for c in small):
                out += small
            else:
                out += f"_{bracket(inner)}" if sign == "_" else f"^{bracket(inner)}"
        elif sign in "{}$&":
            out, i = out + (" " if sign == "&" else ""), i + 1
        else:
            out, i = out + sign, i + 1
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in out.splitlines()]
    return "\n".join(filter(None, lines))


def power(found: re.Match) -> str:
    value = found[0].translate(FROM_HIGH)
    if value in ("2", "3"):
        return {"2": " square ", "3": " cube "}[value]
    charge = re.fullmatch(r"(\d*)([+-])", value)
    if charge:  # an ion, such as Cu²⁺
        return f" {charge[1]} {'plus' if charge[2] == '+' else 'minus'} "
    return f" to the power {value.replace('-', 'minus ')} "


def spell(found: re.Match) -> str:
    """A chemical formula letter by letter: Na₂CO₃ is said "N A 2 C O 3"."""
    marks = {"(": ", bracket", "[": ", bracket", ")": "bracket closed", "]": "bracket closed"}
    signs = re.findall(r"\d+|[A-Za-z]|[()\[\]]", found[0].translate(FROM_LOW))
    return " " + " ".join(marks.get(sign, sign.upper()) for sign in signs) + " "


# Without this list, a name such as McDonald would be spelled out.
ELEMENTS = """H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr
Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce W Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Th U Pu""".split()
ELEMENT = rf"(?:(?:{'|'.join(sorted(ELEMENTS, key=len, reverse=True))})[₀-₉]*)"
FORMULA = re.compile(
    rf"(?<![A-Za-z])(?=[A-Za-z()\[\]]*[₀-₉]|(?:[A-Z][a-z]?)*[A-Z][a-z](?:[A-Z][a-z]?)+(?![a-z])|[A-Z]+[a-z]\b)"
    rf"(?:{ELEMENT}|[(\[]{ELEMENT}+[)\]][₀-₉]*){{2,}}(?![a-z])|(?<![A-Za-z]){ELEMENT}(?<=[₀-₉])"
)


def sayable(text: str) -> str:
    """The same text with every symbol in words. Ordinary text comes back unchanged."""
    if "\\" in text or "$" in text:
        try:
            text = flat(text)
        except Unknown:
            text = re.sub(r"[${}\\]", " ", text)  # an unknown command is said by its name, not left out
    text = re.sub(r"\s*\(https?://[^\s()]*\)", "", text)  # the same address once more
    text = re.sub(r"https?://(?:www\.)?([^\s/()]+)[^\s()]*", r"\1", text)
    text = re.sub(r"(?<=[^\s\d=(])(?:\[\d{1,3}\])+(?=[\s.,;।]|$)", "", text)  # a reference to a footnote
    text = re.sub(r"_{2,}|\.{4,}|…{2,}|(?:_ ){2,}", " blank ", text)  # a gap to fill in
    text = re.sub(r"(?<=\s)[xX](?=\s*[₀-₉(]?\d)", "×", text) if re.search(r"\d\s+[xX]\s+\d", text) else text
    text = re.sub(r"\blim\s*_\(([^()→]*)→([^()]*)\)", r"limit, as \1 goes to \2, of", text)
    text = re.sub(r"\((aq|s|l|g)\)", lambda m: f", {STATES[m[1]]}, ", text)
    text = FORMULA.sub(spell, text)
    text = re.sub(r"\s*°\s*([CFK])\b", lambda m: f" degree {dict(C='Celsius', F='Fahrenheit', K='Kelvin')[m[1]]}", text)
    text = text.replace("°", " degree ")
    text = re.sub(f"[{re.escape(HIGH)}]+", power, text)
    text = re.sub(r"\^(\([^()]*\)|\S+)", r" to the power \1 ", text)
    text = re.sub(f"[{re.escape(LOW)}]+", lambda m: f" {m[0].translate(FROM_LOW)} ", text)
    text = re.sub(r"(?<=[A-Za-z0-9)])_(\([^()]*\)|\w+)", r" \1 ", text)
    if re.search(r"[=→⇌+×÷√∑∫≈≠≤≥∝]", text):  # a formula, so a slash divides and a dash takes away
        text = re.sub(r"\)\s*/\s*", "), all divided by ", text)
        text = re.sub(r"(?<=[A-Za-z0-9])\s*/\s*(?=[A-Za-z0-9(])", " by ", text)
        text = re.sub(r"(?<=[A-Za-z0-9)])\s*-\s*(?=[A-Za-z0-9(])", " minus ", text) if "=" in text else text
        text = re.sub(r"\(([^()]*[+−/=×][^()]*)\)", r", bracket, \1, bracket closed, ", text)
    text = re.sub(r"(?<=[A-Za-z0-9 ,])[−](?=[\s\w])|^[−]", " minus ", text)
    for sign, word in (SIGNS | GREEK).items():
        text = text.replace(sign, f" {word} ")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\s+([,.;:?!।])", r"\1", text)
    return re.sub(r",(?:\s*,)+", ",", re.sub(r",\s*([.?!।])", r"\1", text)).strip(" ,") if text.strip() else text
