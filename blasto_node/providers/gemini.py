import re

from .base import CodingProvider, classify_failure


class GeminiProvider(CodingProvider):
    told_time_limit = True
    api_key_vars = ("GEMINI_API_KEY", "GOOGLE_API_KEY")
    option_names = frozenset()

    def build_command(self, prompt):
        config = self.config
        cmd = [*(config.command or ["gemini"]), "-p", prompt]
        if config.model:
            cmd += ["-m", config.model]
        return [*cmd, "--yolo", *config.extra_args]

    @staticmethod
    def classify_failure(stdout, stderr):
        tail = stdout[-2000:] + "\n" + stderr[-2000:]
        if re.search("RESOURCE_EXHAUSTED|quota", tail, re.I):
            return True, False
        if re.search(r"\b429\b", tail):
            return False, True
        return classify_failure(stdout, stderr)
