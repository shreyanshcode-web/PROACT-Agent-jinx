from __future__ import annotations

import asyncio
import csv
import hashlib
import os
import threading
import uuid
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

app = FastAPI(title="PROACT Agent Jinx API", version="1.0.0")


def _configured_origins() -> list[str]:
    origins = {
        "http://localhost:3000",
        "http://localhost:4173",
        "http://localhost:5173",
        "http://localhost:8080",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:4173",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:8080",
    }
    for key in ("ALLOWED_ORIGINS", "CORS_ORIGINS", "FRONTEND_URL"):
        for item in os.getenv(key, "").split(","):
            cleaned = item.strip().rstrip("/")
            if cleaned:
                origins.add(cleaned)
    return sorted(origins)


app.add_middleware(
    CORSMiddleware,
    allow_origins=_configured_origins(),
    allow_origin_regex=r"^https://([a-zA-Z0-9-]+\.)*vercel\.app$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Path to CSV storing users
USER_DB_PATH = Path(__file__).resolve().parent / "users.csv"
_user_lock = threading.Lock()

# Simple in-memory queue and task log for agent prompt integration
message_queue: asyncio.Queue[str] = asyncio.Queue()
task_history: deque[dict[str, Any]] = deque(maxlen=50)


class Prompt(BaseModel):
    prompt: str


class AuthPayload(BaseModel):
    username: str
    password: str


def _hash_password(pw: str) -> str:
    return hashlib.sha256(pw.encode("utf-8")).hexdigest()


def _ensure_user_db() -> None:
    if not USER_DB_PATH.exists():
        with USER_DB_PATH.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(["username", "password_hash"])


def _load_users() -> dict[str, str]:
    with _user_lock:
        _ensure_user_db()
        users: dict[str, str] = {}
        with USER_DB_PATH.open("r", encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle)
            for row in reader:
                username = (row.get("username") or "").strip()
                password_hash = (row.get("password_hash") or "").strip()
                if username:
                    users[username] = password_hash
        return users


def _append_user(username: str, password_hash: str) -> None:
    with _user_lock:
        _ensure_user_db()
        with USER_DB_PATH.open("a", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow([username, password_hash])


def _discover_jinx_capabilities() -> dict[str, dict[str, int]]:
    micro_dir = Path(__file__).resolve().parent.parent / "jinx" / "micro"
    if not micro_dir.is_dir():
        return {}
    caps: dict[str, dict[str, int]] = {}
    for entry in sorted(micro_dir.iterdir()):
        if not entry.is_dir() or entry.name.startswith("__"):
            continue
        files = [
            f
            for f in entry.iterdir()
            if f.is_file() and f.suffix == ".py" and not f.name.startswith("__")
        ]
        submods = [
            d
            for d in entry.iterdir()
            if d.is_dir() and (d / "__init__.py").exists()
        ]
        caps[entry.name] = {"files": len(files), "modules": len(submods)}
    return caps


@app.get("/")
async def root() -> dict[str, Any]:
    return {
        "service": "proact-agent-jinx-api",
        "status": "ok",
        "health": "/health",
        "docs": "/docs",
    }


@app.post("/api/signup")
async def signup(payload: AuthPayload) -> dict[str, str]:
    username = payload.username.strip()
    if not username or not payload.password:
        raise HTTPException(status_code=400, detail="Username and password are required")
    users = _load_users()
    if username in users:
        raise HTTPException(status_code=400, detail="Username already exists")
    _append_user(username, _hash_password(payload.password))
    return {"status": "created", "username": username}


@app.post("/api/login")
async def login(payload: AuthPayload) -> dict[str, str]:
    username = payload.username.strip()
    users = _load_users()
    stored_hash = users.get(username)
    if not stored_hash or stored_hash != _hash_password(payload.password):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    return {"token": username}


@app.post("/api/prompt")
async def receive_prompt(
    data: Prompt, token: Optional[str] = Depends(lambda: None)
) -> dict[str, Any]:
    """Receive a user prompt, put it in the queue, and return a structured reply."""
    prompt_text = data.prompt.strip()
    if not prompt_text:
        raise HTTPException(status_code=400, detail="Prompt cannot be empty")
    await message_queue.put(prompt_text)
    task_entry = {
        "id": uuid.uuid4().hex[:12],
        "prompt": prompt_text,
        "status": "queued",
        "reply": f"You said: {prompt_text}",
        "queue_depth": message_queue.qsize(),
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    task_history.appendleft(task_entry)
    return task_entry


@app.get("/api/tasks")
async def list_tasks() -> dict[str, Any]:
    return {
        "queue_depth": message_queue.qsize(),
        "tasks": list(task_history),
    }


@app.get("/api/capabilities")
async def list_capabilities() -> dict[str, Any]:
    caps = _discover_jinx_capabilities()
    return {
        "categories": len(caps),
        "capabilities": caps,
    }


@app.get("/health")
@app.get("/api/health")
async def health_check() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": "proact-agent-jinx-api",
        "llm_provider": os.getenv("JINX_LLM_PROVIDER", "gemini"),
        "queue_depth": message_queue.qsize(),
        "tasks_recorded": len(task_history),
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.getenv("PORT", "8000")),
    )
