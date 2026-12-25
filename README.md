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

Day 1. The pipeline runs end to end: a 90-second lecture clip became two spoken Hindi descriptions in 15 seconds.

- [x] Compare Clef and Themis on lecture frames
- [x] Choose the vision model
- [ ] When the same graph comes back, describe only what changed
- [ ] Build the narrated video, which pauses the lecture at each graph
- [ ] Spoken questions about a graph
- [ ] Public web app

## Results so far

**Which model decides that a frame needs describing?** We sampled 124 frames from five MIT lectures and labelled them by eye before scoring. 11 unclear frames were left out. Of the other 113, 29 show a graph, chart, map or diagram.

| Model | Correct | Graphs missed | False alarms | Median time per frame |
|---|---|---|---|---|
| Clef, 27B, Sarvam Token Factory | 113 / 113 | 0 | 0 | 0.28 s |
| Themis, 2B, ours, Hugging Face shared GPU | 113 / 113 | 0 | 0 | 3.95 s |

The times include the network and, for Themis, waiting for a shared GPU. This test was too easy to separate the two models, and some frames show the same slide twice.

**Which model reads the graph?** We ran three models on six graphs in Hindi and Tamil and checked the answers by eye. Two of the graphs have eight printed values each. Gemma 4 read all 16 correctly in the Hindi runs and was the fastest, at about 1 second. GLM-5.3 Flash and DeepSeek V4.1 Flash both misread some, so Drishya uses Gemma 4. Its weak spot is loose wording: it said wages fell for every other group when one had risen by 0.4%.

To repeat these, run `bench/sample.sh`, then `bench/gates.py` and `bench/readers.py`.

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

The test frames come from MIT OpenCourseWare [14.310x](https://ocw.mit.edu/courses/14-310x-data-analysis-for-social-scientists-spring-2023/) and [14.01](https://ocw.mit.edu/courses/14-01-principles-of-microeconomics-fall-2023/) (CC BY-NC-SA 4.0). They are downloaded by the script and are not stored here.

The idea of pausing a lecture to describe its graphs comes from [Visual Narrator](https://github.com/samarth6/visual-narrator) by samarth6 and mitvanshika. Drishya's code is written from scratch.
