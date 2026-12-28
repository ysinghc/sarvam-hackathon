from drishya.study.generators.mindmap import (
    clean_summary,
    cover_sections,
    dedupe_sections,
    drop_skipped,
    mapping_sections,
    reparent_numbered,
    reparent_sections,
    tree_from_model,
)
from drishya.study.ingest import blocks_from_pdf, extract_text, heading_is_noise, looks_like_heading, looks_like_pdf_heading
from drishya.study.knowledge import fts_query, hierarchical_summaries, make_chunks, make_topics


LIGHT = """# Light and refraction

## What refraction is

Refraction is the bending of light when it passes from one medium into another.

## Lenses

A convex lens is thicker in the middle and brings parallel rays to a focus.
"""


def test_markdown_headings_become_blocks():
    extracted = extract_text(LIGHT)
    headings = [block.text for block in extracted.blocks if block.kind == "heading"]
    assert "Light and refraction" in headings
    assert "Lenses" in headings
    assert extracted.language == "en-IN"


def test_short_titles_look_like_headings():
    assert looks_like_heading("Laws of refraction")
    assert looks_like_heading("LENSES")
    assert not looks_like_heading("A convex lens is thicker in the middle.")


def test_chunks_follow_headings():
    extracted = extract_text(LIGHT)
    blocks = [
        {"id": f"b{i}", "kind": block.kind, "text": block.text, "page": block.page, "level": block.level}
        for i, block in enumerate(extracted.blocks, start=1)
    ]
    chunks = make_chunks("src", blocks)
    assert chunks
    assert any("Lenses" in chunk["section_path"] for chunk in chunks)
    topics = make_topics("ws", "src", blocks, chunks)
    labels = [topic["label"] for topic in topics]
    assert "Light and refraction" in labels
    assert "Lenses" in labels


def test_search_query_keeps_words():
    assert "convex" in fts_query("What is a convex lens?")


PAPER = """Attention Is All You Need
Ashish Vaswani∗
Google Brain
avaswani@google.com
Abstract
The dominant sequence transduction models are based on complex recurrent networks.
1 Introduction
Recurrent neural networks have been established as state of the art.
3.2 Attention
An attention function maps a query and keys to an output.
3.2.1 Scaled Dot-Product Attention
We call our particular attention Scaled Dot-Product Attention.
3.5 Positional Encoding
P E(pos,2i) = sin(pos/100002i/dmodel)
Table 3: Variations on the Transformer architecture.
1 512 512 5.29 24.9
4 128 128 5.00 25.5
6 Results
The Transformer achieves strong translation quality.
6.2 Model Variations
We present these results in Table 3.
6.3 English Constituency Parsing
The Transformer generalizes well to English constituency parsing.
7 Conclusion
We presented the Transformer.
"""


def test_pdf_keeps_sections_and_demotes_tables():
    blocks = blocks_from_pdf(PAPER, 1)
    headings = [block.text for block in blocks if block.kind == "heading"]
    tables = [block.text for block in blocks if block.kind == "table"]
    equations = [block.text for block in blocks if block.kind == "equation"]
    assert "1 Introduction" in headings
    assert "3.2.1 Scaled Dot-Product Attention" in headings
    assert "6.3 English Constituency Parsing" in headings
    assert "7 Conclusion" in headings
    assert "1 512 512 5.29 24.9" not in headings
    assert "Ashish Vaswani∗" not in headings
    assert any("5.29" in row for row in tables)
    assert any("sin(pos" in row for row in equations)
    assert looks_like_pdf_heading("1 Introduction")
    assert not looks_like_pdf_heading("1 512 512 5.29 24.9")
    assert not looks_like_pdf_heading("Graphs Avg. # nodes Avg. # edges Min # nodes Max # nodes Tasks Metric")
    assert not looks_like_pdf_heading("Low Medium High")
    assert heading_is_noise("Heterophilic Homophilic")
    assert heading_is_noise("Low-pass High-pass Band-pass Band-rejection Comb")
    assert not heading_is_noise("Encoder and Decoder Stacks")
    assert looks_like_pdf_heading("3.1 Encoder and Decoder Stacks")
    assert heading_is_noise("SPECFORMER: SPECTRAL GRAPH NEURAL NET-")
    wrapped = blocks_from_pdf("SPECFORMER: SPECTRAL GRAPH NEURAL NET-\nWORKS MEET TRANSFORMERS\n1 INTRODUCTION\nSpectral graph networks.", 1)
    assert any(block.kind == "heading" and "NETWORKS MEET TRANSFORMERS" in block.text for block in wrapped)
    assert not any(block.text.endswith("-") for block in wrapped if block.kind == "heading")


def test_numbered_subsections_keep_their_parent():
    blocks = [
        {"id": f"b{i}", "kind": block.kind, "text": block.text, "page": block.page, "level": block.level}
        for i, block in enumerate(blocks_from_pdf(PAPER, 1), start=1)
    ]
    chunks = make_chunks("src", blocks)
    topics = make_topics("ws", "src", blocks, chunks)
    by_label = {topic["label"]: topic for topic in topics}
    parent = {topic["id"]: topic["label"] for topic in topics}
    assert parent[by_label["3.2.1 Scaled Dot-Product Attention"]["parent_id"]] == "3.2 Attention"
    assert parent[by_label["6.3 English Constituency Parsing"]["parent_id"]] == "6 Results"
    labels = [topic["label"] for topic in topics]
    assert labels.count("Attention Is All You Need") == 1
    assert "1 512 512 5.29 24.9" not in labels


def test_unstructured_notes_are_split_into_mapping_passages():
    chunk = {
        "id": "chk_notes",
        "section_path": "Notes",
        "text": "Yesterday I watered the tomato pots in the evening. The leaves opened again after twenty minutes. This morning the soil was still damp, so I skipped watering. One pot near the wall stayed wetter because the wall blocked the wind.",
        "page_start": 1,
    }
    sections = mapping_sections([chunk])
    assert len(sections) >= 2
    assert all(section["evidence_ids"] == ["chk_notes"] for section in sections)
    assert all("tomato" in section["summary"].lower() or "soil" in section["summary"].lower() or "pot" in section["summary"].lower() or "leaves" in section["summary"].lower() or "water" in section["summary"].lower() for section in sections)


def test_named_subsection_moves_under_its_section():
    tree = {
        "id": "n0",
        "parent_id": None,
        "label": "Paper",
        "children": [
            {"id": "n1", "parent_id": "n0", "label": "Training", "children": [
                {"id": "n2", "parent_id": "n1", "label": "Optimizer", "children": []},
            ]},
            {"id": "n3", "parent_id": "n0", "label": "Training Data and Batching", "children": []},
        ],
    }
    sections = [
        {"path": "5 Training", "evidence_ids": ["chk_train"]},
        {"path": "5 Training / 5.1 Training Data and Batching", "evidence_ids": ["chk_data"]},
    ]
    fixed = reparent_sections(tree, sections)
    training = next(child for child in fixed["children"] if child["label"] == "Training")
    assert any(child["label"] == "Training Data and Batching" for child in training["children"])
    assert all(child["label"] != "Training Data and Batching" for child in fixed["children"])


def test_numbered_subsection_is_reparented_and_summary_is_cleaned():
    tree = {
        "id": "n0",
        "parent_id": None,
        "label": "Paper",
        "children": [
            {"id": "n1", "parent_id": "n0", "label": "6 Results", "children": [
                {"id": "n2", "parent_id": "n1", "label": "6.1 Machine Translation", "children": []},
            ]},
            {"id": "n3", "parent_id": "n0", "label": "6.2 Model Variations", "children": []},
        ],
    }
    fixed = reparent_numbered(tree)
    results = next(child for child in fixed["children"] if child["label"] == "6 Results")
    assert any(child["label"] == "6.2 Model Variations" for child in results["children"])
    assert all(child["label"] != "6.2 Model Variations" for child in fixed["children"])
    cleaned = clean_summary('Queries come from the decoder. evidence_ids: ["chk_1"]')
    assert "decoder" in cleaned
    assert "evidence_ids" not in cleaned


def test_nested_summaries_survive_table_noise():
    chunks = [
        {"id": "chk_root", "section_path": "Paper", "text": "A paper about attention.", "page_start": 1},
        {"id": "chk_model", "section_path": "3 Model Architecture", "text": "The encoder and decoder stacks.", "page_start": 2},
        {"id": "chk_enc", "section_path": "3 Model Architecture / 3.1 Encoder and Decoder Stacks", "text": "The encoder has six layers.", "page_start": 3},
        {"id": "chk_train", "section_path": "5 Training", "text": "Training uses Adam.", "page_start": 4},
        {"id": "chk_data", "section_path": "5 Training / 5.1 Training Data and Batching", "text": "Batches group sentences.", "page_start": 4},
    ]
    for index in range(30):
        chunks.append(
            {
                "id": f"chk_row_{index}",
                "section_path": f"1 512 512 {index}.25 24.9",
                "text": "Table row with BLEU numbers 27.3 38.1.",
                "page_start": 8,
            }
        )
    sections = hierarchical_summaries(chunks)
    paths = [section["path"] for section in sections]
    assert "3 Model Architecture / 3.1 Encoder and Decoder Stacks" in paths
    assert "5 Training / 5.1 Training Data and Batching" in paths
    assert not any("512" in path for path in paths)


def test_hierarchical_summaries_cover_every_chunk():
    chunks = [
        {"id": "chk_1", "section_path": "Intro", "text": "Alpha idea.", "page_start": 1},
        {"id": "chk_2", "section_path": "Intro", "text": "More alpha.", "page_start": 1},
        {"id": "chk_3", "section_path": "Results", "text": "BLEU 28.4 on the test set.", "page_start": 2},
    ]
    sections = hierarchical_summaries(chunks, budget=40)
    text = " ".join(section["summary"] + " " + section["path"] for section in sections)
    assert sections
    assert "Alpha" in text and "BLEU" in text
    assert any(section["evidence_ids"] for section in sections)


def test_parent_summary_keeps_attention_under_model_architecture():
    reply = {
        "nodes": [
            {"id": "n0", "parent_id": None, "label": "Paper", "summary": "Root", "evidence_ids": ["chk_root"]},
            {"id": "n1", "parent_id": "n0", "label": "Model Architecture", "summary": "Encoder decoder", "evidence_ids": ["chk_model"]},
            {"id": "n2", "parent_summary": "n1", "label": "Attention", "summary": "Queries and keys", "evidence_ids": ["chk_attn"]},
            {"id": "n3", "parent_id": "n2", "label": "Scaled Dot-Product Attention", "summary": "Scale the dot product", "evidence_ids": ["chk_dot"]},
        ]
    }
    tree = tree_from_model(reply, {"chk_root", "chk_model", "chk_attn", "chk_dot"}, [], 4)
    model = next(child for child in tree["children"] if child["label"] == "Model Architecture")
    assert any(child["label"] == "Attention" for child in model["children"])
    assert all(child["label"] != "Attention" for child in tree["children"])


def test_hindi_labels_do_not_duplicate_covered_sections():
    tree = {
        "id": "n0",
        "parent_id": None,
        "label": "Paper",
        "evidence_ids": ["chk_root"],
        "children": [
            {
                "id": "n1",
                "parent_id": "n0",
                "label": "मॉडल आर्किटेक्चर",
                "evidence_ids": ["chk_model"],
                "children": [
                    {"id": "n2", "parent_id": "n1", "label": "ध्यान तंत्र", "evidence_ids": ["chk_attn"], "children": []},
                ],
            },
            {
                "id": "n3",
                "parent_id": "n0",
                "label": "प्रशिक्षण",
                "evidence_ids": ["chk_train"],
                "children": [],
            },
        ],
    }
    sections = [
        {"path": "3 Model Architecture", "summary": "Encoder", "evidence_ids": ["chk_model"]},
        {"path": "3 Model Architecture / 3.2 Attention", "summary": "Attention", "evidence_ids": ["chk_attn"]},
        {"path": "5 Training", "summary": "Training", "evidence_ids": ["chk_train"]},
        {"path": "5 Training / 5.1 Training Data and Batching", "summary": "Batches", "evidence_ids": ["chk_data"]},
    ]
    aliases = {
        "model architecture": "मॉडल आर्किटेक्चर",
        "attention": "ध्यान तंत्र",
        "training": "प्रशिक्षण",
    }
    covered = cover_sections(tree, sections, 4, aliases)
    labels = [child["label"] for child in covered["children"]]
    assert "Model Architecture" not in labels
    assert "Training" not in labels
    training = next(child for child in covered["children"] if child["label"] == "प्रशिक्षण")
    assert any(child["label"] == "Training Data and Batching" for child in training["children"])
    model = next(child for child in covered["children"] if child["label"] == "मॉडल आर्किटेक्चर")
    assert any(child["label"] == "ध्यान तंत्र" for child in model["children"])


def test_reference_nodes_are_dropped_and_duplicate_sections_merge():
    tree = {
        "id": "n0",
        "parent_id": None,
        "label": "Paper",
        "children": [
            {"id": "n1", "parent_id": "n0", "label": "परिणाम", "evidence_ids": ["chk_results"], "children": [
                {"id": "n2", "parent_id": "n1", "label": "मशीन अनुवाद", "evidence_ids": ["chk_mt"], "children": []},
            ]},
            {"id": "n3", "parent_id": "n0", "label": "संदर्भ", "evidence_ids": ["chk_ref"], "children": []},
            {"id": "n4", "parent_id": "n0", "label": "Results", "evidence_ids": ["chk_results"], "children": [
                {"id": "n5", "parent_id": "n4", "label": "Machine Translation", "evidence_ids": ["chk_mt"], "children": []},
            ]},
        ],
    }
    sections = [
        {"path": "6 Results", "evidence_ids": ["chk_results"]},
        {"path": "6 Results / 6.1 Machine Translation", "evidence_ids": ["chk_mt"]},
        {"path": "References", "evidence_ids": ["chk_ref"]},
    ]
    aliases = {"results": "परिणाम", "machine translation": "मशीन अनुवाद", "training": "प्रशिक्षण", "training data and batching": "प्रशिक्षण डेटा"}
    cleaned = dedupe_sections(drop_skipped(tree, sections), sections, aliases)
    labels = [child["label"] for child in cleaned["children"]]
    assert "संदर्भ" not in labels
    assert labels.count("Results") + labels.count("परिणाम") == 1
    results = cleaned["children"][0]
    child_labels = [child["label"] for child in results["children"]]
    assert child_labels.count("Machine Translation") + child_labels.count("मशीन अनुवाद") == 1


def test_training_child_keeps_its_own_label_and_parent():
    from drishya.study.generators.mindmap import align_labels, reparent_sections

    tree = {
        "id": "n0",
        "parent_id": None,
        "label": "Paper",
        "children": [
            {
                "id": "n1",
                "parent_id": "n0",
                "label": "Training",
                "evidence_ids": ["chk_train"],
                "children": [],
            },
            {
                "id": "n2",
                "parent_id": "n0",
                "label": "प्रशिक्षण",
                "evidence_ids": ["chk_data"],
                "children": [
                    {"id": "n3", "parent_id": "n2", "label": "Optimizer", "evidence_ids": ["chk_opt"], "children": []},
                ],
            },
        ],
    }
    sections = [
        {"path": "5 Training", "evidence_ids": ["chk_train"]},
        {"path": "5 Training / 5.1 Training Data and Batching", "evidence_ids": ["chk_data"]},
        {"path": "5 Training / 5.3 Optimizer", "evidence_ids": ["chk_opt"]},
    ]
    aliases = {"training": "प्रशिक्षण", "training data and batching": "प्रशिक्षण डेटा", "optimizer": "ऑप्टिमाइज़र"}
    align_labels(tree, sections, aliases)
    fixed = reparent_sections(tree, sections, aliases)
    training = next(child for child in fixed["children"] if child["label"] == "Training")
    labels = [child["label"] for child in training["children"]]
    assert "प्रशिक्षण डेटा" in labels
    assert "Optimizer" in labels
    assert all(child["label"] != "प्रशिक्षण" for child in fixed["children"])



def test_unstructured_concepts_and_wrapped_titles_survive():
    from drishya.study.generators.mindmap import paper_title_of

    tree = {"id": "n0", "parent_id": None, "label": "Garden", "children": [
        {"id": "n1", "parent_id": "n0", "label": "Watering", "evidence_ids": ["chk_1"], "children": []},
        {"id": "n2", "parent_id": "n0", "label": "Soil", "evidence_ids": ["chk_1"], "children": []},
    ]}
    notes = [{"path": "Notes / part 1", "evidence_ids": ["chk_1"]}, {"path": "Notes / part 2", "evidence_ids": ["chk_1"]}]
    assert len(dedupe_sections(tree, notes, {})["children"]) == 2
    chunks = [
        {"id": "a", "section_path": "Optics", "text": "Optics"},
        {"id": "b", "section_path": "Optics / Lenses", "text": "Lenses bend light."},
        {"id": "c", "section_path": "Optics / Mirrors", "text": "Mirrors reflect light."},
    ]
    assert paper_title_of(chunks) == "Optics"
    assert [s["path"] for s in mapping_sections(chunks)] == ["Optics", "Lenses", "Mirrors"]
    flat = [{"id": "a", "section_path": "Plants", "text": "x"}, {"id": "b", "section_path": "Animals", "text": "y"}]
    assert paper_title_of(flat) == ""


def test_child_sharing_parent_name_is_kept():
    from drishya.study.generators.mindmap import drop_noise, skip_section

    assert not skip_section("Training Data and Batching", "Training")
    tree = {"id": "n0", "parent_id": None, "label": "Paper", "children": [
        {"id": "n1", "parent_id": "n0", "label": "Training", "children": [
            {"id": "n2", "parent_id": "n1", "label": "Training Data and Batching", "children": []},
        ]},
    ]}
    assert drop_noise(tree)["children"][0]["children"]
