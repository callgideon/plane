"""Queue one Celery task through the broker and wait for the worker's task-succeeded event for that task's own id.

Run inside the worker container, from stdin: python - <task name> <args as JSON> <timeout s>. Exits 0 on that
event, 1 on task-failed or task-rejected for it, on a timeout, or if no worker turned events on.
Plane has no result backend, and its logging drops celery's "succeeded" lines; worker stats count a task when
it is accepted, not when it finishes. The event consumer is attached before the task is sent, so none of its
events can be missed.
"""

import json
import socket
import sys
import time
from functools import partial

from kombu import Consumer

from plane.celery import app

name, args, timeout = sys.argv[1], json.loads(sys.argv[2]), float(sys.argv[3])
if not app.control.enable_events(reply=True, timeout=5):
    sys.exit("no worker answered enable_events")
outcome = None


def on_event(event):  # every event, batched or not, as the Receiver decodes it
    global outcome
    if event.get("uuid") == task_id and event.get("type") in ("task-succeeded", "task-failed", "task-rejected"):
        outcome = event["type"]


task_id = None
with app.connection_for_read() as conn:
    recv = app.events.Receiver(conn, handlers={"*": on_event})
    channel = conn.default_channel
    # the receiver's own consumer, on this one connection, consuming before the send: none of the task's events
    # can pass unseen (the receiver's capture would consume on a clone, and its queue drops messages after 5 s)
    with recv.get_consumers(partial(Consumer, channel), channel)[0]:
        task_id = app.send_task(name, args=args).id
        end = time.monotonic() + timeout
        while outcome is None and time.monotonic() < end:
            try:
                conn.drain_events(timeout=1)
            except socket.timeout:
                pass
print(f"{name} {task_id}: {outcome or 'no outcome in time'}")
sys.exit(0 if outcome == "task-succeeded" else 1)
