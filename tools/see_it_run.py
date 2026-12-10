"""Starts the whole stack, fights it through the page in headless Chrome, and checks what a visitor sees.

    python tools/see_it_run.py                                      the live stack (about four minutes), then the recording page
    python tools/see_it_run.py https://lukascs.github.io/boss-bars/   only the published recording page

The stack runs as its own Compose project (bossbars-check) on its own ports and is removed at the end.
Needs Docker, Playwright and an installed Chrome. Exit code 1 when a check fails.
"""
import functools
import http.server
import json
import os
import pathlib
import socket
import subprocess
import sys
import threading
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
BOARD_PORT, GRAFANA_PORT = 8107, 3107
BOARD = f"http://127.0.0.1:{BOARD_PORT}"
GRAFANA = f"http://127.0.0.1:{GRAFANA_PORT}"
ENV = {**os.environ, "BOARD_PORT": str(BOARD_PORT), "GRAFANA_PORT": str(GRAFANA_PORT)}
results = []


def check(name, good, detail=""):
    results.append(bool(good))
    print(("ok   " if good else "FAIL ") + name, detail, flush=True)


def compose(*args, timeout=900):
    return subprocess.run(["docker", "compose", "-p", "bossbars-check", *args], cwd=ROOT, env=ENV, capture_output=True, timeout=timeout)


def port_free(port):
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1", port)) != 0


def state():
    with urllib.request.urlopen(BOARD + "/api/state", timeout=5) as answer:
        return json.load(answer)


def wait_for(test, seconds, every=1.0):
    """Waits until test() is true. Returns the seconds it took, or None."""
    started = time.monotonic()
    while time.monotonic() - started < seconds:
        try:
            if test():
                return round(time.monotonic() - started, 1)
        except Exception:
            pass
        time.sleep(every)
    return None


def all_fine():
    now = state()
    return len(now["bosses"]) == 4 and all(boss["verdict"] == "fine" and boss["hp"] is not None and boss["hp"] >= 99 and not boss["alerts"] and not boss["chaos"] for boss in now["bosses"])


def post(body):
    request = urllib.request.Request(BOARD + "/api/chaos", data=json.dumps(body).encode(), method="POST")
    try:
        return urllib.request.urlopen(request, timeout=5).status
    except urllib.error.HTTPError as error:
        return error.code


def live(p):
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1100, "height": 1250})
    problems = []
    page.on("pageerror", lambda e: problems.append(str(e)))
    page.goto(BOARD)
    page.wait_for_selector("body[data-mode=live] .boss")
    card = lambda name: page.locator(f".boss[data-boss={name}]")
    attr = lambda name, key: card(name).get_attribute(f"data-{key}")
    log = lambda: page.locator("#log li").all_inner_texts()

    check("the page finds four bosses, ordered from the entrance inwards", page.locator(".boss h3").all_text_contents() == ["gate", "forge", "vault", "oracle"], str(page.locator(".boss h3").all_text_contents()))
    check("it says the numbers are live and links to Grafana", "Live" in page.inner_text("#mode") and page.locator("#grafana a").get_attribute("href") == GRAFANA + "/")
    meter = card("vault").locator("[role=meter]")
    check("a health bar is a meter with a value and a text for screen readers", meter.get_attribute("aria-valuenow") in ("100", "99.9") and "of 100, Fine" in meter.get_attribute("aria-valuetext"), meter.get_attribute("aria-valuetext"))
    check("a healthy boss shows its numbers", "Called by gate. Calls nobody." in card("vault").inner_text() and " ms" in card("vault").locator(".numbers").inner_text() and "0.0 %" in card("vault").locator(".numbers").inner_text())

    # First fight: vault starts to fail.
    button = card("vault").locator("button[data-mode=errors]")
    button.focus()
    page.keyboard.press("Enter")
    check("a hit pressed with the keyboard lands in the combat log", wait_for(lambda: any('You hit vault with "Errors"' in line for line in log()), 10) is not None, log()[0] if log() else "")
    took = wait_for(lambda: attr("vault", "state") in ("hurt", "dying"), 40, 0.5)
    check("vault's bar drops", took is not None, f"{took} s after the hit, health {attr('vault', 'hp')}")
    check("the button keeps the keyboard focus while the numbers change", page.evaluate("document.activeElement.dataset.mode") == "errors")
    check("while a hit lasts, the hit buttons are off and the seconds left are shown", button.get_attribute("aria-disabled") == "true" and "Errors:" in card("vault").locator(".chaos-note").inner_text(), card("vault").locator(".chaos-note").inner_text())
    took = wait_for(lambda: attr("vault", "verdict") == "source" and attr("gate", "verdict") == "victim", 30, 0.5)
    check("vault is named as the source, gate as its victim, forge and oracle stay fine", took is not None and "Hurt by vault" in card("gate").inner_text() and "The trouble starts here" in card("vault").inner_text()
          and attr("forge", "state") == "fine" and attr("oracle", "state") == "fine", card("gate").locator(".verdict").inner_text())
    took = wait_for(lambda: card("vault").locator(".alerts li").count() > 0 and any("BossHurt: vault is hurt" in line or "BossDying: vault" in line for line in log()), 40, 0.5)
    check("Prometheus raises an alert, and Alertmanager's report shows in the log", took is not None, card("vault").locator(".alerts").inner_text())
    page.wait_for_timeout(700)
    page.screenshot(path=ROOT / "docs" / "board.png")
    took = wait_for(all_fine, 120)
    check("everybody heals when the hit ends, and the alerts end by themselves", took is not None and wait_for(lambda: any("ended for vault" in line for line in log()), 20) is not None, f"{took} s")

    # Second fight: oracle is knocked down. forge calls it, gate calls forge; gate gives up before it reaches vault.
    card("oracle").locator("button[data-mode=down]").click()
    took = wait_for(lambda: attr("oracle", "state") == "dying" and attr("forge", "verdict") == "victim" and attr("gate", "verdict") == "victim", 50, 0.5)
    check("knocked down, oracle is dying and the source; forge and gate are victims in a chain", took is not None and attr("oracle", "verdict") == "source"
          and "Hurt by oracle" in card("forge").inner_text() and "Hurt by forge" in card("gate").inner_text(), f"{took} s, oracle health {attr('oracle', 'hp')}")
    took = wait_for(lambda: attr("vault", "verdict") in ("silent", "fine") and attr("vault", "verdict") != "source" and attr("oracle", "state") == "dying", 5, 0.5)
    check("vault, which nobody reaches now, is never blamed", took is not None, attr("vault", "verdict"))
    page.wait_for_timeout(700)
    page.screenshot(path=ROOT / "docs" / "knocked-down.png")
    took = wait_for(all_fine, 150)
    check("oracle comes back by itself and the raid heals", took is not None, f"{took} s")

    check("a hit on something that is not a boss is refused", post({"boss": "prometheus", "mode": "down"}) == 400 and post({"boss": "vault", "mode": "explode"}) == 400)
    rules = json.loads(compose("exec", "-T", "prometheus", "wget", "-qO-", "http://localhost:9090/api/v1/rules").stdout)["data"]["groups"]
    health = [rule["health"] for group in rules for rule in group["rules"]]
    check("Prometheus loaded 6 recording rules and 3 alert rules, all healthy", len(health) == 9 and set(health) == {"ok"} and sum(rule["type"] == "alerting" for group in rules for rule in group["rules"]) == 3, str(health))
    check("no script errors on the board", not problems, "; ".join(problems))

    page.set_viewport_size({"width": 1400, "height": 900})
    page.goto(GRAFANA + "/d/boss-bars/boss-bars?kiosk")
    page.wait_for_selector("text=Health over time", timeout=60000)
    page.wait_for_timeout(6000)
    text = page.inner_text("body")
    check("Grafana shows the dashboard with data in all five panels", all(title in text for title in ["Health now", "Health over time", "Calls a second", "Share of calls that failed", "95 % of calls answered within"]) and "No data" not in text and "oracle" in text)
    page.screenshot(path=ROOT / "docs" / "grafana.png")
    browser.close()


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def recording(p, url):
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1100, "height": 1100})
    problems = []
    page.on("pageerror", lambda e: problems.append(str(e)))
    page.goto(url)
    page.wait_for_selector("body[data-mode=recording] .boss")
    attr = lambda name, key: page.locator(f".boss[data-boss={name}]").get_attribute(f"data-{key}")
    check("without a board the page says it plays a recording of a real run", "Recording" in page.inner_text("#mode") and "recorded on 20" in page.inner_text("#replay-about"), page.inner_text("#replay-about")[:60])
    check("the recording has four bosses", page.locator(".boss h3").all_text_contents() == ["gate", "forge", "vault", "oracle"])
    check("the hit buttons are off and the page says why", page.locator(".chaos button[aria-disabled=true]").count() == 12 and "live board only" in page.locator(".boss[data-boss=gate] .chaos-note").inner_text())
    first = page.inner_text("#clock")
    page.wait_for_timeout(2500)
    check("it plays by itself", page.inner_text("#clock") != first, f"second {first} -> {page.inner_text('#clock')}")
    page.locator("#play").click()
    paused = page.inner_text("#clock")
    page.wait_for_timeout(1600)
    check("Pause stops it", page.inner_text("#clock") == paused and page.inner_text("#play") == "Play")
    frames = json.loads(page.evaluate("fetch('recording.json').then(r => r.text())"))["frames"]
    target = next(i for i, frame in enumerate(frames) if any(b["name"] == "oracle" and b["verdict"] == "source" and b["hp"] < 20 for b in frame["bosses"]))
    page.locator("#scrub").focus()
    page.evaluate("(i) => { const s = document.getElementById('scrub'); s.value = i; s.dispatchEvent(new Event('input', { bubbles: true })); }", target)
    check("the slider jumps to the moment oracle is down: oracle the source, forge and gate victims", attr("oracle", "state") == "dying" and attr("oracle", "verdict") == "source" and attr("forge", "verdict") == "victim" and attr("gate", "verdict") == "victim",
          f"second {page.inner_text('#clock')}, oracle {attr('oracle', 'hp')}")
    check("the log shows what had happened by then, newest first", "You hit oracle" in page.inner_text("#log") and page.locator("#log li").count() >= 5, page.locator("#log li").first.inner_text())
    page.keyboard.press("ArrowRight")
    check("the slider works with the arrow keys", page.inner_text("#clock") == str((target + 1) * 2), page.inner_text("#clock"))
    if not url.startswith("https"):
        page.screenshot(path=ROOT / "docs" / "recording.png")
    page.set_viewport_size({"width": 390, "height": 800})
    check("the page fits a phone", page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
    check("no script errors", not problems, "; ".join(problems))
    browser.close()


def main():
    url = sys.argv[1] if len(sys.argv) > 1 else None
    static = None
    started = False
    try:
        with sync_playwright() as p:
            if not url:
                check("ports 8107 and 3107 are free before the start", port_free(BOARD_PORT) and port_free(GRAFANA_PORT))
                if not results[-1]:
                    return 1
                started = True
                up = compose("up", "-d", "--build")
                check("the stack of ten containers starts", up.returncode == 0, up.stderr.decode("utf-8", "replace").strip().splitlines()[-1] if up.returncode else "")
                took = wait_for(all_fine, 180, 2)
                check("the raid is healthy: four bosses at full health, no alerts", took is not None, f"{took} s after the start")
                if took is not None:
                    live(p)
                static = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT / "board" / "web")))
                threading.Thread(target=static.serve_forever, daemon=True).start()
            recording(p, url or f"http://127.0.0.1:{static.server_address[1]}/")
    finally:
        if static:
            static.shutdown()
        if started:
            compose("down", "-v", "--remove-orphans", timeout=300)
            print("stack removed; ports free again:", port_free(BOARD_PORT) and port_free(GRAFANA_PORT))
    print(sum(results), "of", len(results))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
