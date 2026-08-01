"""Standalone entry point - run this directly."""
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
from server import app
import uvicorn

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8720)
