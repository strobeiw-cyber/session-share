#!/bin/bash
# Double-click on macOS: set up, put the relay online for testers anywhere, and launch.
cd "$(dirname "$0")"
exec "./Start Session Share.command" --share
