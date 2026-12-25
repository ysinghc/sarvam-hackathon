# Drishya

**Explains the graphs in lecture videos aloud, in Indian languages, for blind and low-vision students.**

Teachers say "as you can see here…" and never say what the graph shows. Drishya finds those moments, reads the graph and describes it in the student's own language.

Built for the Sarvam Year-End Hackathon (25–30 December 2026).

## How it works

| Step | What runs it |
|---|---|
| 1. Hear the teacher, with a time for every word | Saaras v4 |
| 2. Find each new picture that holds still | ffmpeg and NumPy, no model |
| 3. Decide whether the picture needs describing | Clef, or [Themis](https://huggingface.co/lothnic/themis-vl-2b), our own 2B decision model |
| 4. Read the graph and write the description | One vision model on Sarvam Token Factory |
| 5. Speak it | Bulbul v4 Flash |

It can describe in 11 languages: Bengali, English, Gujarati, Hindi, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil and Telugu.

## Status

Day 1. The steps are written and covered by offline tests, but the full pipeline has not been run against the live Sarvam APIs yet.

- [ ] Compare Clef and Themis on lecture frames
- [ ] Choose the vision model by testing Indian-language descriptions
- [ ] Build the narrated video, which pauses the lecture at each graph
- [ ] Spoken questions about a graph
- [ ] Public web app

## Run it

You need Python 3.11 or later, [uv](https://docs.astral.sh/uv/), ffmpeg and a [Sarvam API key](https://indus.sarvam.ai/key-management).

```
cp .env.example .env      # then add your key
uv sync
uv run drishya lecture.mp4 --language hi-IN --out out
```

`out/` gets `moments.json`, plus a picture and a WAV file for each description. Add `--gate themis` to use Themis in place of Clef.

Run the tests with `uv run pytest`. They need no key.

## Credits

The idea of pausing a lecture to describe its graphs comes from [Visual Narrator](https://github.com/samarth6/visual-narrator) by samarth6 and mitvanshika. Drishya's code is written from scratch.
