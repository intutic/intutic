# The Codex image of agents.json: the stub's image with Codex installed.
ARG BASE
FROM ${BASE}
RUN npm install -g @openai/codex@0.180.0
