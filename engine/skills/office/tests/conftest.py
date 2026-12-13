"""Pilas: on a Mac the tests never drive the real Office for Mac unless asked (PILAS_OFFICE_MAC_LIVE=1),
because it shows macOS permission prompts (Automation, data of other apps). Without it they run as if
Office were absent (PILAS_OFFICE=0); test_office_mac.py checks the Mac bridge with a fake osascript."""
import os
import sys

if sys.platform == "darwin" and os.environ.get("PILAS_OFFICE_MAC_LIVE") != "1":
    os.environ["PILAS_OFFICE"] = "0"
