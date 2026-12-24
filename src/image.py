# /// script
# requires-python = ">=3.11"
# dependencies = ["modal==1.5.0"]
# ///
"""Builds the Dockerfile on Modal and publishes it as secretary:<version>, where convex/shared/boxes.ts finds it.
Python because Modal's TypeScript library cannot copy files into an image. Modal reuses every layer that is unchanged."""
import subprocess
from pathlib import Path

import modal

root = Path(__file__).parent.parent
# The commit, marked if there are changes on top of it.
version = subprocess.check_output(["git", "-C", root, "describe", "--always", "--abbrev=40", "--exclude=*", "--dirty"], text=True).strip()
image = modal.Image.from_dockerfile(root / "Dockerfile", context_dir=root)
with modal.enable_output():
    image.build(modal.App.lookup("secretary", create_if_missing=True))
image.publish(f"secretary:{version}")
print(f"published secretary:{version}. Boxes use it once Convex knows: npx convex env set SECRETARY_IMAGE secretary:{version}")
