"""Compile the shared web pages into the package. Everything else is in pyproject.toml."""
from pathlib import Path

from setuptools import setup
from setuptools.command.build_py import build_py

PAGES = ("dashboard", "login")


class BuildPages(build_py):
    """Write the pages as a Python module, so that images contain only the compiled .pyc and no JavaScript source."""

    def run(self):
        super().run()
        if self.editable_mode:
            return
        package = Path(self.build_lib) / "blasto_node"
        lines = [f"{name} = {Path('blasto_node', name + '.js').read_text(encoding='utf8').split('`')[1]!r}\n" for name in PAGES]
        (package / "_pages.py").write_text("".join(lines), encoding="utf8")

    def get_outputs(self, include_bytecode=True):
        return [*super().get_outputs(include_bytecode), str(Path(self.build_lib) / "blasto_node" / "_pages.py")]


setup(cmdclass={"build_py": BuildPages})
