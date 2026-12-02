#!/bin/sh
# TrackerPath NAS Agent autostart script for Synology DSM (/usr/local/etc/rc.d/S99trackerpath_agent.sh)

SCRIPT="/usr/local/bin/trackerpath_nas_agent.py"
PIDFILE="/var/run/trackerpath_agent.pid"
LOGFILE="/var/log/trackerpath_agent.log"
PORT="${TRACKERPATH_AGENT_PORT:-5099}"
TOKEN="${TRACKERPATH_AGENT_TOKEN:-}"

is_running() {
    [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

start_agent() {
    if is_running; then
        echo "TrackerPath NAS Agent is already running (PID $(cat "$PIDFILE"))."
        return 0
    fi
    if [ ! -f "$SCRIPT" ]; then
        echo "Error: $SCRIPT not found."
        return 1
    fi
    ARGS="--port $PORT"
    if [ -n "$TOKEN" ]; then
        ARGS="$ARGS --token $TOKEN"
    fi
    nohup /usr/bin/env python3 "$SCRIPT" $ARGS >>"$LOGFILE" 2>&1 &
    echo $! > "$PIDFILE"
    sleep 1
    if is_running; then
        echo "TrackerPath NAS Agent started on port $PORT (PID $(cat "$PIDFILE"))."
    else
        echo "Failed to start TrackerPath NAS Agent. Check $LOGFILE"
        return 1
    fi
}

stop_agent() {
    if is_running; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 1
    fi
    rm -f "$PIDFILE"
    # Fallback cleanup if PID file was stale
    for pid in $(ps w 2>/dev/null | awk '/trackerpath_nas_agent\.py/ && !/awk/ {print $1}'); do
        kill "$pid" 2>/dev/null || true
    done
    echo "TrackerPath NAS Agent stopped."
}

case "$1" in
    start)
        start_agent
        ;;
    stop)
        stop_agent
        ;;
    restart)
        stop_agent
        start_agent
        ;;
    status)
        if is_running; then
            echo "running (PID $(cat "$PIDFILE"))"
            exit 0
        else
            echo "stopped"
            exit 1
        fi
        ;;
    *)
        echo "Usage: $0 {start|stop|restart|status}"
        exit 1
        ;;
esac
