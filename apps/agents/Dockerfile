# Agents service (FastAPI). Base images pinned by version and digest.
FROM python:3.13.18-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.15@sha256:e590846f4776907b254ac0f44b5b380347af5d90d668138ca7938d1b0c2f98d3 /uv /bin/uv
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
# --locked: fails if uv.lock does not match pyproject (same versions and hashes as in development)
RUN uv sync --locked --no-dev --no-install-project
COPY mp_agents ./mp_agents

FROM python:3.13.18-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
WORKDIR /app
ENV PATH=/app/.venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# pip is not used at runtime: removed to reduce the attack surface
RUN pip uninstall -y pip setuptools wheel 2>/dev/null; rm -rf /root/.cache \
 && useradd --system --uid 10001 --no-create-home agents
COPY --from=build /app/.venv .venv
COPY --from=build /app/mp_agents mp_agents
USER 10001
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3).status == 200 else 1)"]
# No --proxy-headers: only the Node API calls it, over the internal network
CMD ["uvicorn", "mp_agents.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
