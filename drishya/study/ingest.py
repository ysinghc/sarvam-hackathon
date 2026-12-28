"""Turn a PDF, Word file, photo or pasted notes into ordered blocks."""

from __future__ import annotations

import io
import re
from dataclasses import dataclass, field

from PIL import Image, UnidentifiedImageError
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from ..page import language_of, read as read_page
from ..sarvam import Sarvam

MAX_PAGES = 60
MAX_OCR_PAGES = 8
LOW_TEXT = 40
INDEX_REV = 2
HEADING = re.compile(r"^(#{1,4}\s+|(?:chapter|section|unit|part)\b|\d+(?:\.\d+){0,3}\s+\S)", re.I)
MARKDOWN = re.compile(r"^(#{1,4})\s+(.*)$")
NUMBERED = re.compile(r"^(\d+(?:\.\d+){0,3})\s+\S")
NUMBERED_TITLE = re.compile(r"^(\d+(?:\.\d+){0,3})\s+[A-Za-z\"“‘].{0,90}$")
SPECIAL_HEADING = re.compile(
    r"^(abstract|references|acknowledgements?|attention visualizations|appendix)$",
    re.I,
)
APPENDIX_HEADING = re.compile(r"^[A-Z]\s+[A-Z][A-Za-z0-9 ,:'’/-]{2,70}$")
TABLE_HEADER = re.compile(
    r"\b(avg\.?|min|max|nodes|edges|bleu|accuracy|dataset|metric|heterophilic|homophilic|node-level|graph-level)\b",
    re.I,
)
NOISE_HEADING = re.compile(
    r"^(low(\s+medium)?(\s+high)?|raw image|mean(\s+mean)+|small|medium|large|heterophilic homophilic|low-pass\b.*)$",
    re.I,
)
TABLE_CAPTION = re.compile(r"^(table|figure|fig\.)\s+\d+", re.I)
EQUATION = re.compile(
    r"(=|≈).{0,60}(sin|cos|softmax|tanh|log|exp|/)|^(p\s*e|pe)\s*\(|attention\s*\(|softmax\s*\(",
    re.I,
)
EMAIL = re.compile(r"\S+@\S+")


class BadSource(ValueError):
    """The file cannot be studied as it is."""


@dataclass
class Block:
    kind: str
    text: str
    page: int | None = None
    level: int = 0
    locator: str = ""
    verified: bool = True


@dataclass
class Extracted:
    blocks: list[Block]
    language: str
    page_count: int
    coverage: str
    kind: str
    ocr_pages: int = 0
    notes: list[str] = field(default_factory=list)


def sniff(data: bytes, filename: str, content_type: str) -> str:
    name = (filename or "").lower()
    kind = (content_type or "").lower()
    if data.startswith(b"%PDF") or name.endswith(".pdf") or "pdf" in kind:
        return "pdf"
    if data[:2] == b"PK" and (name.endswith(".docx") or "wordprocessingml" in kind):
        return "docx"
    if kind.startswith("image/") or name.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".tif", ".tiff")):
        return "image"
    try:
        Image.open(io.BytesIO(data)).verify()
        return "image"
    except (UnidentifiedImageError, OSError, ValueError):
        pass
    if name.endswith((".txt", ".md", ".markdown")) or kind.startswith("text/") or _looks_like_text(data):
        return "text"
    raise BadSource("Send a PDF, Word file, photo, or pasted notes.")


def _looks_like_text(data: bytes) -> bool:
    sample = data[:4000]
    if not sample or b"\x00" in sample:
        return False
    try:
        sample.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def extract(data: bytes, filename: str, content_type: str, sarvam: Sarvam | None = None) -> Extracted:
    kind = sniff(data, filename, content_type)
    if kind == "pdf":
        return extract_pdf(data, sarvam)
    if kind == "docx":
        return extract_docx(data)
    if kind == "image":
        return extract_image(data, sarvam)
    return extract_text(data.decode("utf-8", "replace"), "text")


def extract_text(text: str, kind: str = "text") -> Extracted:
    blocks = blocks_from_plain(text)
    if not any(block.text.strip() for block in blocks):
        raise BadSource("There is no text to study in this file.")
    language = language_of("\n".join(block.text for block in blocks), "en-IN")
    return Extracted(blocks, language, 1, "1 of 1 section read from the text", kind)


def extract_docx(data: bytes) -> Extracted:
    try:
        from docx import Document
    except ImportError as problem:
        raise BadSource("Word files cannot be opened on this computer.") from problem
    try:
        document = Document(io.BytesIO(data))
    except Exception as problem:
        raise BadSource("This Word file could not be opened.") from problem
    blocks: list[Block] = []
    for index, paragraph in enumerate(document.paragraphs, start=1):
        text = paragraph.text.strip()
        if not text:
            continue
        style = (paragraph.style.name or "") if paragraph.style is not None else ""
        heading = re.match(r"Heading\s+(\d+)", style, re.I)
        if heading:
            blocks.append(Block("heading", text, None, min(4, int(heading.group(1))), f"paragraph {index}"))
        else:
            blocks.append(Block("text", text, None, 0, f"paragraph {index}"))
    for table_number, table in enumerate(document.tables, start=1):
        rows = [" | ".join(cell.text.strip() for cell in row.cells) for row in table.rows]
        text = "\n".join(row for row in rows if row.strip(" |"))
        if text:
            blocks.append(Block("table", text, None, 0, f"table {table_number}"))
    if not blocks:
        raise BadSource("This Word file has no readable text.")
    language = language_of("\n".join(block.text for block in blocks), "en-IN")
    return Extracted(blocks, language, 1, f"{len(blocks)} blocks read from the Word file", "docx")


def extract_image(data: bytes, sarvam: Sarvam | None) -> Extracted:
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except (UnidentifiedImageError, OSError) as problem:
        raise BadSource("This picture could not be opened.") from problem
    if not sarvam:
        raise BadSource("A photo needs Sarvam to read it. Set SARVAM_API_KEY, or paste the notes as text.")
    parts, language = read_page(sarvam, image.convert("RGB"))
    blocks = [
        Block(part.kind if part.kind != "picture" else "picture", part.text or part.spoken, 1, 1 if part.kind == "heading" else 0, "page 1")
        for part in parts
        if (part.text or part.spoken).strip()
    ]
    if not blocks:
        raise BadSource("I found nothing to read on this page.")
    return Extracted(blocks, language, 1, "1 of 1 page read with Sarvam", "image", ocr_pages=1)


def extract_pdf(data: bytes, sarvam: Sarvam | None) -> Extracted:
    try:
        reader = PdfReader(io.BytesIO(data))
    except (PdfReadError, ValueError) as problem:
        raise BadSource("This PDF could not be opened.") from problem
    if reader.is_encrypted:
        try:
            if reader.decrypt("") == 0:
                raise BadSource("This PDF is locked with a password.")
        except Exception as problem:
            raise BadSource("This PDF is locked with a password.") from problem
    pages = list(reader.pages)
    if not pages:
        raise BadSource("This PDF has no pages.")
    if len(pages) > MAX_PAGES:
        raise BadSource(f"Please keep a PDF to {MAX_PAGES} pages for now.")
    native: dict[int, str] = {}
    thin: list[int] = []
    for number, page in enumerate(pages, start=1):
        try:
            text = (page.extract_text() or "").strip()
        except Exception:
            text = ""
        native[number] = text
        if len(text) < LOW_TEXT:
            thin.append(number)
    blocks: list[Block] = []
    ocr_pages = 0
    notes: list[str] = []
    ocr_budget = thin[:MAX_OCR_PAGES] if sarvam else []
    skipped = [page for page in thin if page not in ocr_budget]
    rendered = render_pages(data, ocr_budget) if ocr_budget else {}
    for number in range(1, len(pages) + 1):
        if number in rendered and sarvam:
            try:
                parts, _ = read_page(sarvam, rendered[number])
                ocr_pages += 1
                for part in parts:
                    text = (part.text or part.spoken).strip()
                    if text:
                        blocks.append(
                            Block(
                                "heading" if part.kind == "heading" else part.kind,
                                text,
                                number,
                                1 if part.kind == "heading" else 0,
                                f"page {number}",
                            )
                        )
                continue
            except Exception:
                notes.append(f"Page {number} could not be read with Sarvam.")
        text = native[number]
        if text:
            for block in blocks_from_plain(text, number, mode="pdf"):
                blocks.append(block)
        elif number in skipped:
            notes.append(f"Page {number} had little text and was left out.")
    if not any(block.text.strip() for block in blocks):
        if thin and not sarvam:
            raise BadSource("This PDF looks scanned. Set SARVAM_API_KEY to read photos, or paste the text.")
        raise BadSource("I found nothing to read in this PDF.")
    if skipped and not sarvam:
        notes.append("Scanned pages need SARVAM_API_KEY. Digital text was kept.")
    blocks = tidy_pdf_blocks(blocks)
    language = language_of("\n".join(block.text for block in blocks)[:8000], "en-IN")
    read = len(pages) - len(skipped)
    coverage = f"{read} of {len(pages)} pages used"
    if ocr_pages:
        coverage += f", {ocr_pages} read with Sarvam"
    if notes:
        coverage += ". " + " ".join(notes[:3])
    return Extracted(blocks, language, len(pages), coverage, "pdf", ocr_pages, notes)


def render_pages(data: bytes, numbers: list[int]) -> dict[int, Image.Image]:
    import pypdfium2 as pdfium

    document = pdfium.PdfDocument(data)
    images = {}
    try:
        for number in numbers:
            page = document[number - 1]
            bitmap = page.render(scale=2)
            images[number] = bitmap.to_pil().convert("RGB")
    finally:
        document.close()
    return images


def blocks_from_plain(text: str, page: int | None = None, mode: str = "plain") -> list[Block]:
    if mode == "pdf":
        return blocks_from_pdf(text, page)
    blocks: list[Block] = []
    locator = f"page {page}" if page else "notes"
    chunks = re.split(r"\n\s*\n", text.replace("\r\n", "\n"))
    if len(chunks) == 1:
        chunks = text.replace("\r\n", "\n").split("\n")
    for raw in chunks:
        line = " ".join(part.strip() for part in raw.splitlines() if part.strip())
        if not line:
            continue
        markdown = MARKDOWN.match(line)
        if markdown:
            blocks.append(Block("heading", markdown.group(2).strip(), page, len(markdown.group(1)), locator))
            continue
        kind = classify_support(line)
        if kind:
            blocks.append(Block(kind, line, page, 0, locator))
            continue
        if looks_like_heading(line):
            blocks.append(Block("heading", re.sub(r"^#+\s*", "", line), page, heading_level(line), locator))
        else:
            blocks.append(Block("text", line, page, 0, locator))
    return blocks


def blocks_from_pdf(text: str, page: int | None = None) -> list[Block]:
    """Keep PDF tables, equations and wrapped lines out of the heading tree."""
    locator = f"page {page}" if page else "notes"
    blocks: list[Block] = []
    pending = ""
    lines = [" ".join(part.strip() for part in raw.splitlines() if part.strip()) for raw in text.replace("\r\n", "\n").split("\n")]

    def flush() -> None:
        nonlocal pending
        if pending:
            blocks.append(Block("text", pending, page, 0, locator))
            pending = ""

    joined: list[str] = []
    skip_next = False
    for index, line in enumerate(lines):
        if skip_next:
            skip_next = False
            continue
        following = next((item for item in lines[index + 1 :] if item), "")
        if line.endswith("-") and following and following[:1].isupper() and len(line) + len(following) <= 90:
            joined.append(line[:-1] + following)
            skip_next = True
            continue
        joined.append(line)
    lines = joined

    for index, line in enumerate(lines):
        if not line:
            flush()
            continue
        markdown = MARKDOWN.match(line)
        if markdown:
            flush()
            blocks.append(Block("heading", markdown.group(2).strip(), page, len(markdown.group(1)), locator))
            continue
        following = next((item for item in lines[index + 1 :] if item), "")
        if looks_like_pdf_heading(line) and not EMAIL.search(following) and "∗" not in line and "†" not in line:
            flush()
            blocks.append(Block("heading", line, page, heading_level(line), locator))
            continue
        kind = classify_support(line)
        if kind:
            flush()
            blocks.append(Block(kind, line, page, 0, locator))
            continue
        if pending and should_join(pending, line):
            pending = f"{pending} {line}"
        else:
            flush()
            pending = line
    flush()
    return blocks


def should_join(previous: str, line: str) -> bool:
    if previous.endswith((".", "?", "!", "।", ":")):
        return False
    if line[:1].islower() or previous.endswith("-"):
        return True
    return len(previous) < 90 and not looks_like_pdf_heading(line) and classify_support(line) is None


def classify_support(line: str) -> str | None:
    if TABLE_CAPTION.match(line) or looks_like_table_row(line):
        return "table"
    if looks_like_equation(line):
        return "equation"
    return None


def looks_like_table_row(line: str) -> bool:
    if len(line) > 120 or line.endswith((".", "?", "!")):
        return False
    numbers = re.findall(r"\d+(?:\.\d+)?", line)
    if len(numbers) < 2:
        return False
    letters = sum(c.isalpha() for c in line)
    digits = sum(c.isdigit() for c in line)
    return digits >= 2 and digits >= letters


def looks_like_equation(line: str) -> bool:
    if len(line) > 90 or line.endswith((".", "?", "!")):
        return False
    if EMAIL.search(line):
        return False
    return bool(EQUATION.search(line) or ("=" in line and re.search(r"[A-Za-z]", line) and len(line.split()) <= 12))


def heading_is_noise(line: str) -> bool:
    text = " ".join((line or "").split())
    if not text or text.endswith("-") or "#" in text:
        return True
    if NOISE_HEADING.match(text):
        return True
    words = text.split()
    if len(words) >= 3 and len(TABLE_HEADER.findall(text)) >= 2 and not NUMBERED_TITLE.match(text):
        return True
    if len(words) >= 3 and len(set(word.lower() for word in words)) <= 2:
        return True
    digits = sum(ch.isdigit() for ch in text)
    letters = sum(ch.isalpha() for ch in text)
    return digits >= 4 and digits > letters


def looks_like_table_header(line: str) -> bool:
    text = " ".join((line or "").split())
    if "#" in text:
        return True
    words = text.split()
    return len(words) >= 3 and len(TABLE_HEADER.findall(text)) >= 2 and not NUMBERED_TITLE.match(text)


def looks_like_pdf_heading(line: str) -> bool:
    if len(line) > 90 or line.endswith((".", "?", "!", "।", ",", "-")) or EMAIL.search(line):
        return False
    if heading_is_noise(line) or classify_support(line) or looks_like_table_header(line):
        return False
    if MARKDOWN.match(line) or NUMBERED_TITLE.match(line) or SPECIAL_HEADING.match(line) or APPENDIX_HEADING.match(line):
        return True
    if "(" in line or ")" in line or "," in line:
        return False
    words = line.split()
    if all(re.fullmatch(r"[A-Z]{1,3}(?:-[A-Z]{1,3})?", word) for word in words):
        return False
    if not (2 <= len(words) <= 8 and line[0].isupper() and len(line) <= 70):
        return False
    if any(ch.isdigit() for ch in line):
        return False
    if words[0].lower() in {"the", "a", "an", "it", "we", "this", "that", "these", "those", "our"}:
        return False
    return True


def tidy_pdf_blocks(blocks: list[Block]) -> list[Block]:
    numbered_titles = {
        re.sub(r"^\d+(?:\.\d+)*\s+", "", block.text).strip().lower()
        for block in blocks
        if block.kind == "heading" and NUMBERED_TITLE.match(block.text)
    }
    cleaned: list[Block] = []
    for index, block in enumerate(blocks):
        if block.kind != "heading":
            cleaned.append(block)
            continue
        text = " ".join(block.text.split())
        numbered = bool(NUMBERED_TITLE.match(text) or SPECIAL_HEADING.match(text) or APPENDIX_HEADING.match(text))
        following = blocks[index + 1] if index + 1 < len(blocks) else None
        table_ahead = False
        if not numbered:
            for later in blocks[index + 1 : index + 4]:
                if later.kind == "heading":
                    break
                if later.kind == "table":
                    table_ahead = True
                    break
                if later.kind == "text" and len(later.text) > 140:
                    break
        duplicate = (not numbered) and text.lower() in numbered_titles
        if heading_is_noise(text) or looks_like_table_header(text) or table_ahead or duplicate or not looks_like_pdf_heading(text):
            kind = "table" if looks_like_table_header(text) or table_ahead else "text"
            cleaned.append(Block(kind, text, block.page, 0, block.locator, block.verified))
            continue
        cleaned.append(Block("heading", text, block.page, heading_level(text), block.locator, block.verified))
    return cleaned


def looks_like_heading(line: str) -> bool:
    if len(line) > 80 or line.endswith((".", "?", "!", "।")):
        return False
    if MARKDOWN.match(line) or HEADING.match(line):
        return True
    letters = [c for c in line if c.isalpha()]
    if letters and len(line) <= 48 and line == line.upper() and len(letters) >= 4:
        return True
    words = line.split()
    return 1 <= len(words) <= 8 and line[0].isupper() and len(line) <= 60


def heading_level(line: str) -> int:
    markdown = MARKDOWN.match(line)
    if markdown:
        return len(markdown.group(1))
    numbered = NUMBERED_TITLE.match(line)
    if numbered:
        return min(4, numbered.group(1).count(".") + 1)
    if SPECIAL_HEADING.match(line) or APPENDIX_HEADING.match(line) or line.lower().startswith(("chapter", "unit", "part")):
        return 1
    return 2
