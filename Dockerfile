# The web app. It needs SARVAM_API_KEY when it runs.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.12 /uv /bin/uv
RUN useradd -m -u 1000 user
WORKDIR /app
COPY pyproject.toml uv.lock README.md ./
COPY drishya drishya
COPY samples samples
COPY demo demo
RUN uv sync --frozen --no-dev
USER user
ENV HOST=0.0.0.0 PORT=7860
EXPOSE 7860
CMD [".venv/bin/drishya-web"]
