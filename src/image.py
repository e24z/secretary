# /// script
# requires-python = ">=3.11"
# dependencies = ["modal==1.5.0"]
# ///
"""Builds the Dockerfile on Modal and publishes it under the name given (image.ts), where convex/shared/boxes.ts finds it.
Python because Modal's TypeScript library cannot copy files into an image. Modal reuses every layer that is unchanged."""
import sys
from pathlib import Path

import modal_proxy  # noqa: F401  first: it has Modal use this machine's proxy, if there is one
import modal

root, name = Path(__file__).parent.parent, sys.argv[1]
image = modal.Image.from_dockerfile(root / "Dockerfile", context_dir=root)
with modal.enable_output():
    image.build(modal.App.lookup("secretary", create_if_missing=True))
image.publish(name)
