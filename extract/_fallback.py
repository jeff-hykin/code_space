"""Let a PR/branch snapshot import modules it doesn't contain from the user's checkout.

Snapshots hold only tracked files, so generated packages (e.g. dimos.msgs.raw, built by dimos/messages/generate_python.py)
are missing. This finder runs after the normal ones and looks in CODE_SPACE_FALLBACK_ROOT for whatever wasn't found.
"""

import importlib.machinery
import os
import sys

FALLBACK = os.environ.get("CODE_SPACE_FALLBACK_ROOT")


class FallbackFinder:
    def find_spec(self, name, path=None, target=None):
        directory = os.path.join(FALLBACK, *name.split(".")[:-1])
        if not os.path.isdir(directory):
            return None
        return importlib.machinery.PathFinder.find_spec(name, [directory])


if FALLBACK and os.path.isdir(FALLBACK) and os.path.abspath(FALLBACK) != os.path.abspath(os.getcwd()):
    sys.meta_path.append(FallbackFinder())
