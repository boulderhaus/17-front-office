FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.12.3 /uv /bin/uv
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PYTHONUNBUFFERED=1
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project
COPY bot ./bot
ENV PATH="/app/.venv/bin:$PATH" PORT=8080
EXPOSE 8080
# SIGTERM: stop taking new calls, let active ones finish (longest call is 420 s).
CMD ["sh", "-c", "exec uvicorn bot.server:app --host 0.0.0.0 --port ${PORT} --timeout-graceful-shutdown 440 --proxy-headers --forwarded-allow-ips='*'"]
