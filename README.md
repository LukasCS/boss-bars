# Boss Bars

Four running services, shown as raid bosses with health bars. The bars are not drawn from a
script: every number comes from OpenTelemetry traces, counted by a collector, turned into
health by Prometheus rules, alerted on by Alertmanager and graphed by Grafana. Three buttons
per boss break it for real (slow, errors, knocked down), and the board says who is the source
of the trouble and who is only a victim.

**A recording of a real run: https://lukascs.github.io/boss-bars/**
(the live board with working buttons needs Docker, see below)

![Oracle knocked down: oracle is the source, forge and gate are victims, vault is fine](docs/knocked-down.png)

![The same numbers over time in Grafana, with the alerts marked](docs/grafana.png)

## Run it

Needs Docker.

```
git clone https://github.com/LukasCS/boss-bars
cd boss-bars
docker compose up -d --build
```

- The board: http://127.0.0.1:8007
- Grafana (no login): http://127.0.0.1:3007

Stop and remove everything: `docker compose down -v`

## What happens when you hit a boss

The raid: `raiders -> gate -> forge -> oracle`, and `gate -> vault`. The raiders send 20 calls
a second.

1. Each service sends a span for every call in and out (`boss/telemetry.cjs`; the service
   itself, `boss/server.cjs`, has no tracing code).
2. The OpenTelemetry Collector's `spanmetrics` connector counts the spans by the service that
   was **called** and by duration (`stack/collector.yaml`).
3. Prometheus computes, every 2 seconds (`stack/rules.yml`):
   - `boss:hp`: the share of the last 20 seconds' calls answered without error within 250 ms;
   - error share, 95th percentile, calls a second, and who calls whom.
4. Three alert rules: `BossHurt` (health under 90), `BossDying` (under 50), `BossSilent`
   (no calls for 15 s). Alertmanager posts each start and end to the board's combat log.
5. The board (`board/server.mjs`, no dependencies) asks Prometheus and decides the verdicts.

## Decisions

- **A boss's health is what its callers measured**, not what it says about itself. A service
  that is down sends no spans at all; its callers' spans show the refused connections. So the
  numbers come from client spans, grouped by the attribute `peer.service`.
- **Source or victim.** A hurt boss whose helpers are all fine is the source. A hurt boss with
  a hurt helper is a victim of that helper. When oracle is down, the board shows the chain:
  gate is hurt by forge, forge is hurt by oracle, oracle is where it starts.
- **Silence is not a wound.** When forge fails, gate gives up before it calls vault, and
  vault gets no calls. The first version blamed vault as a second source. Now a boss with no
  calls has no health and the verdict "nobody is calling it: look at gate". A real run of the
  recorder found this, and a test holds it.
- **A healed helper is remembered for 15 seconds.** A caller's bar heals a few seconds after
  its helper's bar. Without the memory, gate was named "source" for that moment.
- **Nothing names a service in the monitoring.** Any service that sends spans with
  `peer.service` to the collector becomes a boss. Only the hit buttons need a list
  (`BOSSES`), and the board refuses a hit on any name outside it.
- **Hardening.** The services run read-only, without capabilities, with memory and process
  limits, on a network that cannot reach the internet. Only the board and Grafana publish a
  port, and only on 127.0.0.1.

## Measured

From the last full check on the laptop (Docker Desktop, 10 containers):

| What | Time |
|---|---|
| Start of the stack until four bosses stand at full health | 8 s |
| Hit "Errors" on vault until its bar is under 90 | 5 s |
| Hit "Knock down" on oracle until oracle is dying and forge and gate are named victims | 16 s |
| End of a hit until all bars are back at 99 or more and all alerts have ended | 33 to 35 s |

The delay has four parts: the services send spans every second, the collector counts every
2 seconds, Prometheus reads every 2 seconds, and health is an average over 20 seconds.

## How it was checked

- `node --test "board/test/*.test.mjs"`: 9 tests of the verdict logic and the board's refusals.
- `python tools/see_it_run.py`: 31 checks. It starts the stack as its own Compose project,
  opens the board in headless Chrome, hits vault with the keyboard, waits for the bar, the
  verdicts, the alert and the log, waits for the healing, knocks oracle down and checks the
  chain, asks Prometheus whether all 9 rules are healthy, opens the Grafana dashboard and
  checks that all five panels have data, then checks the recording page (play, pause,
  slider, phone width) and removes the stack.
- GitHub Actions runs both on every push before the recording page is published.

The recording on the published page is `board/web/recording.json`, written by
`python tools/record.py` from a real run (83 states, one every 2 seconds, and the 31 log
entries of that run). Nothing in it is edited.

## Limits

- Traces are counted, not kept: there is no trace store (Tempo, Jaeger), so you cannot open
  one slow call and look at its spans.
- Health is a 20 second average. A failure shorter than a few seconds barely moves a bar.
- "Source" and "victim" come from who calls whom and who is hurt. Two bosses that fail at
  the same time for one outside reason (a full disk they share) would both be named sources,
  which is right, but the board cannot know the shared reason.
- "Knock down" closes the service's port; the process and container stay. A crashed
  container would look the same to the callers, but that path is not what is tested.
- The services are small stand-ins that sleep and call each other. Row 91 of the same plan
  (an order system of six services) is meant to send its traces here.
- One machine, 20 calls a second. Nothing here says how the stack behaves under real load.

MIT licence.
