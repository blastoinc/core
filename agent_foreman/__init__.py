"""Compatibility imports for scripts that predate Blasto Node."""

import sys
from importlib import import_module
from pkgutil import walk_packages

import blasto_node
from blasto_node import *
from blasto_node import USER_AGENT, __all__, __version__

# Share classes, registries and module state across both import paths.
for _, name, _ in walk_packages(blasto_node.__path__, "blasto_node."):
    if name != "blasto_node.__main__":
        module = import_module(name)
        sys.modules[name.replace("blasto_node.", __name__ + ".", 1)] = module
        if name.count(".") == 1:
            globals()[name.split(".")[1]] = module
