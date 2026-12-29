# Drishya

**Reads textbook pages and lectures aloud in Indian languages, for blind and low-vision students. The pictures, tables and formulas are read too.**

A screen reader reads the text of a textbook. Then it goes silent at the diagram, runs the table together and drops the small 2 in H₂O. Drishya reads the whole page. It also pauses a lecture at its visuals, such as graphs, diagrams, tables, maps and formulas, and describes them aloud.

**[Open Drishya](https://drishya.lothnic.dev)** · [Read a page](https://drishya.lothnic.dev/read.html) · [Hear a lecture](https://drishya.lothnic.dev/watch.html) · [Watch the 2-minute demo](https://drishya.lothnic.dev/demos.html)

<video src="https://github.com/user-attachments/assets/78153b76-7992-4619-8f16-eda29465ced8" controls width="100%"></video>

The film is 36 seconds long. If it does not play here, [watch it on our site](https://drishya.lothnic.dev/demos.html).

## What it does

- **Reads a page.** Take a photo or choose a PDF, and pick a language. The first sentence plays after about 7 seconds. Tables are read row by row, formulas sign by sign, and pictures are described.
- **Explains a lecture.** Choose one of 20 MIT lectures, or paste a YouTube or MIT OpenCourseWare link. Drishya pauses at each new visual and describes it.
- **Answers questions.** Press Q and ask aloud about the page or visual. Press T on a page to talk it through on a call.
- **Explores a diagram or table** part by part, by keyboard or voice.
- **Makes study packs.** In Drishya Co-work, teachers and students turn a chapter into notes, a quiz and a revision plan. Changes to connected apps, such as Google Docs, wait for approval.

It speaks Bengali, English, Gujarati, Hindi, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil and Telugu. Every control has a key. For low vision, the sentence being read lights up and the text can grow until one word fills a phone screen.

Only Co-work, saved files and connected apps need an account.

[![The page reader describing the water-cycle picture in Hindi, with English subtitles](demo/app.jpg)](https://drishya.lothnic.dev/demos.html)

## How it works

| Job | What runs it |
|---|---|
| Read the page or slide in order | Document AI (Sarvam Vision) |
| Decide which lecture frames need describing | [Themis](https://huggingface.co/lothnic/themis-vl-2b), our own 2B model, or Clef |
| Describe the picture | Gemma 4 on Sarvam Token Factory |
| Check each sentence against the picture and drop what it does not support | Clef or Themis |
| Translate | Sarvam 105B, with Sarvam Translate as backup |
| Speak | Bulbul v4 Flash |
| Hear the student and the teacher | Saaras v4 |
| Hold a call about the page | Sarvam Voice Agents |
| Make study packs | Sarvam Managed Agents |

## What we measured

| Test | Result |
|---|---|
| Does this lecture frame need describing? | Clef and Themis: 113 of 113 right |
| Spoken questions about two graphs, in Hindi | 40 of 40 right, about 2 seconds each |
| Where is it in the picture? | 70 of 70 right, up from 55 before we sent each picture cut out |
| Is the student's practice answer right? | 34 of 36 judged correctly |

These are small tests that we ran ourselves. [How we ran them, and where Drishya fails](docs/results.md).

**Known limits**

- Blind and low-vision students have not tried it yet, and native speakers have not checked the translations.
- We checked 11 printed pages. Handwriting, long mathematics and pages with three or more columns are not tested.
- Figures with several small charts can still be misread.
- A call knows the words on the page but not the pictures. Use Q to ask about a picture.

## Run it

You need Python 3.11 or later, [uv](https://docs.astral.sh/uv/), ffmpeg, the Noto fonts and a [Sarvam API key](https://indus.sarvam.ai/key-management).

```
cp .env.example .env      # then add your key
uv sync
uv run drishya-web        # the web app, at http://localhost:8000
uv run drishya lecture.mp4 --language hi-IN --out out    # describe your own lecture
uv run pytest tests       # needs no key
```

[Options, calls, hosting and limits](docs/running.md) · [Diagram and table explorers](docs/explorer-setup.md)

## Team and credits

Built for the Sarvam Year-End Hackathon 2026 by Team Unfortunately: Mayank Joshi ([Lothnic](https://github.com/Lothnic)), Yuvraj Singh Chauhan ([ysinghc](https://github.com/ysinghc)) and Ashmeet Singh Sandhu ([ASHMEET555](https://github.com/ASHMEET555)).

- **Idea:** pausing a lecture to describe its graphs comes from [Visual Narrator](https://github.com/samarth6/visual-narrator) by samarth6 and mitvanshika. Drishya's code is written from scratch.
- **Pages:** [College Physics 2e](https://openstax.org/details/books/college-physics-2e) and [Concepts of Biology](https://openstax.org/details/books/concepts-biology) by OpenStax, © Rice University, CC BY-NC-SA 4.0 (access for free at openstax.org). [जल चक्र](https://hi.wikipedia.org/wiki/जल_चक्र) from Hindi Wikipedia, CC BY-SA 4.0, with a diagram by the U.S. Geological Survey. Our readings and translations keep the same licences.
- **Lectures:** MIT OpenCourseWare [14.310x](https://ocw.mit.edu/courses/14-310x-data-analysis-for-social-scientists-spring-2023/) and [14.01](https://ocw.mit.edu/courses/14-01-principles-of-microeconomics-fall-2023/), CC BY-NC-SA 4.0. The clip in `demo/` and `samples/` is from 14.310x, [Lecture 23](https://www.youtube.com/watch?v=C5JjMP8m-4E). We added pauses, descriptions and captions, under the same licence.
