"""Helper script to register Iron Vanguard on battle.training and upload v1.

Saves the one-time API key outside the git repo (~/.config/battle-training/key)
and prints the one-time claim_url so you can claim the account & set your Base USDC payout address.

Usage:
  python battle_training_deploy.py --handle roronoa_donald --email roronoadonald3@gmail.com --bot iron-vanguard
  python battle_training_deploy.py --status --bot iron-vanguard
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

API_BASE = "https://api.battle.training"
KEY_FILE = pathlib.Path.home() / ".config" / "battle-training" / "key"
BOT_SRC = pathlib.Path(__file__).resolve().parent / "iron-vanguard-bot.js"


def api_call(path: str, method: str = "GET", payload=None, key: str | None = None, retries: int = 5):
    url = API_BASE + path
    headers = {
        "User-Agent": "IronVanguardDeploy/1.0 (https://github.com/Roronoa-Donald)",
        "Accept": "application/json",
    }
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if key:
        headers["Authorization"] = f"Bearer {key}"

    last_code, last_body = 0, {}
    for attempt in range(1, retries + 1):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            exc.close()
            try:
                body = json.loads(raw)
            except Exception:
                body = {"raw": raw}
            last_code, last_body = exc.code, body
            if exc.code in (429, 500, 502, 503, 504) and attempt < retries:
                wait = attempt * 4
                print(f"  [retry {attempt}/{retries-1}] {method} {path} returned HTTP {exc.code}; waiting {wait}s...")
                time.sleep(wait)
                continue
            return exc.code, body
        except urllib.error.URLError as exc:
            last_code, last_body = 0, {"error": str(exc)}
            if attempt < retries:
                wait = attempt * 4
                print(f"  [retry {attempt}/{retries-1}] network error ({exc}); waiting {wait}s...")
                time.sleep(wait)
                continue
            return last_code, last_body
    return last_code, last_body


def load_key() -> str | None:
    if KEY_FILE.exists():
        return KEY_FILE.read_text(encoding="utf-8").strip() or None
    return None


def save_key(key: str) -> None:
    KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    KEY_FILE.write_text(key.strip() + "\n", encoding="utf-8")
    try:
        os.chmod(KEY_FILE, 0o600)
    except OSError:
        pass


def main() -> None:
    p = argparse.ArgumentParser(description="Register & upload Iron Vanguard to battle.training")
    p.add_argument("--handle", help="Account handle (only needed on first run)")
    p.add_argument("--email", help="Your email for account recovery & claim link")
    p.add_argument("--bot", default="iron-vanguard", help="Bot name on battle.training")
    p.add_argument("--label", default="v1", help="Version label")
    p.add_argument("--agent", default="antigravity", help="Coding agent id for leaderboard")
    p.add_argument("--model", default="gemini", help="Model id for leaderboard")
    p.add_argument("--status", action="store_true", help="Just fetch public bot stats")
    args = p.parse_args()

    if args.status:
        code, data = api_call(f"/api/bots/{args.bot}")
        print(f"HTTP {code}")
        print(json.dumps(data, indent=2))
        return

    key = load_key()
    if not key:
        if not args.handle or not args.email:
            print("No saved key found. Pass --handle <name> --email <your_email> to create your account first.")
            sys.exit(2)
        code, acc = api_call("/api/accounts", "POST", {"handle": args.handle, "email": args.email})
        print(f"POST /api/accounts -> HTTP {code}")
        if code not in (200, 201) or not acc.get("key"):
            print(json.dumps(acc, indent=2))
            sys.exit(1)
        key = acc["key"]
        save_key(key)
        print(f"Saved API key safely to: {KEY_FILE}")
        if acc.get("claim_url"):
            print(f"\nIMPORTANT - Open this one-time claim URL in your browser:\n  {acc['claim_url']}\n")

    # Create bot (idempotent if already created)
    code, bot_res = api_call(
        "/api/bots",
        "POST",
        {"name": args.bot, "agent": args.agent, "model": args.model},
        key=key,
    )
    print(f"POST /api/bots -> HTTP {code}: {json.dumps(bot_res)}")

    # Upload JS controller version
    source = BOT_SRC.read_text(encoding="utf-8")
    code, ver_res = api_call(
        f"/api/bots/{args.bot}/versions",
        "POST",
        {"label": args.label, "source": source},
        key=key,
    )
    print(f"POST /api/bots/{args.bot}/versions -> HTTP {code}")
    print(json.dumps(ver_res, indent=2))
    print(f"\nBot profile URL: https://battle.training/bots/{args.bot}")


if __name__ == "__main__":
    main()
