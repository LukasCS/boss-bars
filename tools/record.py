"""Records a real run of the board for the page that has no services behind it.

    docker compose up -d --build
    python tools/record.py                     (about four minutes; writes board/web/recording.json)

It reads the board's state every two seconds while three things happen, one after the other:
vault starts to fail, forge turns slow, oracle is knocked down. Nothing in the file is made up.
"""
import json
import pathlib
import sys
import time
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8007"
STEP = 2
OUT = pathlib.Path(__file__).resolve().parent.parent / "board" / "web" / "recording.json"
PLAN = [("vault", "errors", 25), ("forge", "slow", 25), ("oracle", "down", 20)]


def state():
    with urllib.request.urlopen(BASE + "/api/state", timeout=5) as answer:
        return json.load(answer)


def hit(boss, mode, seconds):
    request = urllib.request.Request(BASE + "/api/chaos", data=json.dumps({"boss": boss, "mode": mode, "seconds": seconds}).encode(), headers={"content-type": "application/json"}, method="POST")
    urllib.request.urlopen(request, timeout=5).read()


def all_fine(now):
    return len(now["bosses"]) == 4 and all(boss["verdict"] == "fine" and not boss["alerts"] and not boss["chaos"] for boss in now["bosses"])


def main():
    deadline = time.time() + 180
    while not all_fine(state()):
        if time.time() > deadline:
            sys.exit("the raid did not become healthy within three minutes")
        time.sleep(2)
    frames = []
    started = None
    todo = list(PLAN)
    calm = 3  # frames of calm before the next hit
    end_at = None
    tick = time.monotonic()
    while True:
        now = state()
        started = started or now["at"]
        frames.append({"at": now["at"], "bosses": now["bosses"]})
        calm = calm - 1 if all_fine(now) else 4
        if calm <= 0 and todo:
            boss, mode, seconds = todo.pop(0)
            hit(boss, mode, seconds)
            print(f"{len(frames) * STEP:4d} s  hit {boss} with {mode}")
            calm = 4
        elif calm <= 0 and end_at is None:
            end_at = len(frames) + 3
        if end_at and len(frames) >= end_at:
            break
        if len(frames) > 240:
            sys.exit("the run did not end within eight minutes")
        tick += STEP
        time.sleep(max(0, tick - time.monotonic()))
    events = sorted((entry for entry in state()["log"] if entry["at"] >= started), key=lambda entry: entry["at"])
    recording = {
        "recordedAt": started, "stepSeconds": STEP, "playEveryMs": 700,
        "story": "vault starts to fail, then forge turns slow, then oracle is knocked down. Each time the alerts fire and end by themselves.",
        "frames": frames, "events": events,
    }
    OUT.write_text(json.dumps(recording, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")
    lowest = {boss: min(f["bosses"][i]["hp"] for f in frames if f["bosses"][i]["hp"] is not None) for i, boss in enumerate(b["name"] for b in frames[0]["bosses"])}
    print(f"{len(frames)} frames, {len(events)} events, {OUT.stat().st_size // 1024} kB; lowest health: {lowest}")


if __name__ == "__main__":
    main()
