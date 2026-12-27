"""The curated MIT OpenCourseWare lecture library shown on the live demo."""

OCW_GALLERY = "https://ocw.mit.edu/courses/14-310x-data-analysis-for-social-scientists-spring-2023/video_galleries/lecture-videos/"
COURSE = "14.310x · Data Analysis for Social Scientists"
READY_NUMBER = "23"

LECTURES = [
    ("01", "Introduction to 14.310x Data Analysis for Social Scientists"),
    ("02", "Fundamentals of Probability"),
    ("03", "Random Variables, Distributions, and Joint Distributions"),
    ("04", "Gathering and Collecting Data"),
    ("05", "Summarizing and Describing Data"),
    ("06", "Joint, Marginal, and Conditional Distributions"),
    ("07", "Functions of Random Variables"),
    ("08", "Moments of Distribution"),
    ("09", "Expectation, Variance, and Introduction to Regression"),
    ("10", "Special Distributions"),
    ("11", "Special Distributions, continued. The Sample Mean, Central Limit Theorem, and Estimation"),
    ("12", "Assessing and Deriving Estimators"),
    ("13", "Confidence Intervals, Hypothesis Testing, and Power Calculations"),
    ("14", "Causality"),
    ("15", "Analyzing Randomized Experiments"),
    ("16", "(More) Explanatory Data Analysis: Nonparametric Comparisons and Regressions"),
    ("17", "The Linear Model"),
    ("20", "Omitted Variable Bias"),
    ("22", "Experimental Design"),
    ("23", "Visualizing Data"),
]

CHART_EDITIONS = [
    ("charts-hindi", "hi-IN", False),
    ("charts-bengali", "bn-IN", False),
    ("charts-gujarati", "gu-IN", False),
    ("charts-kannada", "kn-IN", False),
    ("charts-malayalam", "ml-IN", False),
    ("charts-marathi", "mr-IN", False),
    ("charts-odia", "od-IN", False),
    ("charts-punjabi", "pa-IN", False),
    ("charts-tamil", "ta-IN", False),
    ("charts-telugu", "te-IN", False),
    ("charts-hindi-dubbed", "hi-IN", True),
]

PREPARED_LANGUAGES = [
    ("hi-IN", "hindi"),
    ("bn-IN", "bengali"),
    ("gu-IN", "gujarati"),
    ("kn-IN", "kannada"),
    ("ml-IN", "malayalam"),
    ("mr-IN", "marathi"),
    ("od-IN", "odia"),
    ("pa-IN", "punjabi"),
    ("ta-IN", "tamil"),
    ("te-IN", "telugu"),
]


def editions(number: str, title: str) -> list[dict]:
    if number == READY_NUMBER:
        return [
            {
                "id": sample_id,
                "language": language,
                "dubbed": dubbed,
                "video": "lecture-hindi.mp4" if dubbed else "lecture.mp4",
                "title": "What makes a good chart",
            }
            for sample_id, language, dubbed in CHART_EDITIONS
        ]
    video = f"lecture-{number}.mp4"
    return [
        {"id": f"lec{number}-{tag}", "language": language, "dubbed": False, "video": video, "title": title}
        for language, tag in PREPARED_LANGUAGES
    ]


def lectures() -> list[dict]:
    entries = []
    for number, title in LECTURES:
        prepared = editions(number, title)
        entry = {
            "id": f"14-310x-lec-{number}",
            "number": number,
            "title": title,
            "course": COURSE,
            "source": "MIT OpenCourseWare",
            "url": OCW_GALLERY,
            "status": "ready",
            "sample": prepared[0]["id"],
            "languages": len([e for e in prepared if not e["dubbed"]]),
            "clip": prepared[0]["title"],
            "editions": [{"id": e["id"], "language": e["language"], "dubbed": e["dubbed"]} for e in prepared],
        }
        entries.append(entry)
    return entries


def all_editions() -> list[dict]:
    out = []
    for number, title in LECTURES:
        for edition in editions(number, title):
            out.append({**edition, "number": number, "lecture_title": title})
    return out
