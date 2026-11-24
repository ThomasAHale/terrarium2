"""Terrarium SDK for Python (SPEC §7.4). Standard library only.

    from terrarium import connect
    office = connect()                          # local host on 127.0.0.1:47900
    office.task_create({"title": "Fix login", "priority": 1, "role": "Coder"})
    office.advisor_send("What is blocked?")
"""
import json
import os
import urllib.error
import urllib.request


def local_token():
    """The local API token the host writes to <DSH_HOME>/terrarium/api-token ("" when absent)."""
    home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    try:
        with open(os.path.join(home, "terrarium", "api-token"), encoding="utf8") as f:
            return f.read().strip()
    except OSError:
        return ""


class Terrarium:
    def __init__(self, url=None, token=None):
        self.base = (url or os.environ.get("TERRARIUM_URL") or "http://127.0.0.1:47900").rstrip("/")
        self.token = token or os.environ.get("TERRARIUM_TOKEN") or local_token()

    def call(self, method, path, body=None):
        headers = {"x-terrarium": "1"}
        data = None
        if body is not None:
            headers["content-type"] = "application/json"
            data = json.dumps(body).encode()
        if self.token:
            headers["authorization"] = "Bearer " + self.token
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                text = res.read().decode()
                return json.loads(text) if text else None
        except urllib.error.HTTPError as e:
            try:
                message = json.loads(e.read().decode()).get("error")
            except Exception:
                message = None
            raise RuntimeError(message or f"HTTP {e.code}") from None
        except urllib.error.URLError as e:
            raise RuntimeError(f"Terrarium host not running at {self.base} ({e.reason})") from None

    # the spec's method set: office.status, task.create, task.update, advisor.send, stop
    def office_status(self):
        return self.call("GET", "/api/state")

    def task_create(self, task):
        return self.call("POST", "/api/tasks", task)["task"]

    def task_update(self, task_id, patch):
        return self.call("PATCH", f"/api/tasks/{task_id}", patch)["task"]

    def advisor_send(self, text):
        return self.call("POST", "/api/messages", {"to": "Advisor", "text": text})["message"]

    def inbox_answer(self, item_id, answer):
        return self.call("POST", f"/api/inbox/{item_id}/answer", {"answer": answer})["item"]

    def stop(self):
        return self.call("POST", "/api/stop", {})

    def resume(self):
        return self.call("POST", "/api/resume", {})


def connect(url=None, token=None):
    return Terrarium(url, token)
