"""Writes the Grafana dashboard (stack/grafana/dashboards/boss-bars.json). Run after changing a panel here."""
import json
import pathlib

SOURCE = {"type": "prometheus", "uid": "prometheus"}


def series(panel_id, title, expr, unit, y, x=0, w=12, **field):
    return {
        "id": panel_id, "type": "timeseries", "title": title, "datasource": SOURCE,
        "gridPos": {"h": 8, "w": w, "x": x, "y": y},
        "targets": [{"refId": "A", "datasource": SOURCE, "expr": expr, "legendFormat": "{{peer_service}}"}],
        "fieldConfig": {"defaults": {"unit": unit, "custom": {"lineWidth": 2, "fillOpacity": 0, "showPoints": "never", "spanNulls": False}, **field}, "overrides": []},
        "options": {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi", "sort": "desc"}},
    }


health_steps = {"mode": "absolute", "steps": [{"color": "red", "value": None}, {"color": "orange", "value": 50}, {"color": "green", "value": 90}]}
dashboard = {
    "uid": "boss-bars", "title": "Boss Bars", "tags": ["boss-bars"], "schemaVersion": 39, "version": 1, "editable": False,
    "time": {"from": "now-5m", "to": "now"}, "refresh": "5s", "timezone": "browser",
    "annotations": {"list": [{
        "name": "Alerts", "datasource": SOURCE, "enable": True, "iconColor": "red",
        "expr": 'ALERTS{alertstate="firing"}', "titleFormat": "{{alertname}}", "textFormat": "{{peer_service}}", "step": "2s",
    }]},
    "panels": [
        {
            "id": 1, "type": "bargauge", "title": "Health now (share of good calls in the last 20 s)", "datasource": SOURCE,
            "gridPos": {"h": 6, "w": 24, "x": 0, "y": 0},
            "targets": [{"refId": "A", "datasource": SOURCE, "expr": "boss:hp", "legendFormat": "{{peer_service}}", "instant": True}],
            "fieldConfig": {"defaults": {"unit": "none", "min": 0, "max": 100, "decimals": 0, "thresholds": health_steps, "color": {"mode": "thresholds"}}, "overrides": []},
            "options": {"orientation": "horizontal", "displayMode": "basic", "showUnfilled": True, "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
        },
        series(2, "Health over time", "boss:hp", "none", 6, min=0, max=100),
        series(3, "Calls a second", "boss:calls:rate", "reqps", 6, x=12, min=0),
        series(4, "Share of calls that failed", "boss:errors:ratio", "percentunit", 14, min=0, max=1),
        series(5, "95 % of calls answered within", "boss:p95:ms", "ms", 14, x=12, min=0),
    ],
}
out = pathlib.Path(__file__).resolve().parent.parent / "stack" / "grafana" / "dashboards" / "boss-bars.json"
out.write_text(json.dumps(dashboard, indent=1) + "\n", encoding="utf-8", newline="\n")
print("written", out.name, len(dashboard["panels"]), "panels")
