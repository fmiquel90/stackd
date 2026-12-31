"""MkDocs hook: serve Mermaid from the guide itself.

Material loads Mermaid from unpkg (floating `mermaid@11`) unless the page already defines it. The
guide shares its origin with the Stackd app (front/Dockerfile), so it must run no third-party
script fetched at view time. This adds the pinned file to the site; mkdocs.yml loads it through
`extra_javascript`. It is downloaded once at build time (3.5 MB: too big to commit) and checked.

To upgrade: change VERSION (same major as the one in Material's bundle) and SHA256.
"""

import hashlib
import logging
import urllib.request
from pathlib import Path

from mkdocs.config.defaults import MkDocsConfig
from mkdocs.exceptions import PluginError
from mkdocs.structure.files import File, Files

VERSION = "11.17.2"
SHA256 = "581ed7d74bd9048d0e3a91363927d72ef22942d7722546b27f7cc29e35390eb8"
URL = f"https://unpkg.com/mermaid@{VERSION}/dist/mermaid.min.js"
SITE_PATH = "assets/javascripts/mermaid.min.js"  # as listed in mkdocs.yml

log = logging.getLogger("mkdocs.hooks.vendor_mermaid")
_serving = False


def on_startup(command: str, dirty: bool) -> None:
    global _serving
    _serving = command == "serve"


def on_files(files: Files, config: MkDocsConfig) -> Files:
    cache = Path(config.config_file_path).parent / ".cache" / f"mermaid-{VERSION}.min.js"
    try:
        content = cache.read_bytes() if cache.exists() else _download()
    except OSError as e:
        # Local preview without network: the guide still opens, without its diagrams.
        if _serving:
            log.warning("Mermaid could not be downloaded, diagrams may not render: %s", e)
            return files
        raise PluginError(f"Mermaid could not be downloaded from {URL}: {e}") from e
    if hashlib.sha256(content).hexdigest() != SHA256:
        raise PluginError(f"Mermaid {VERSION} does not match its pinned SHA-256 ({URL}, {cache})")
    if not cache.exists():
        cache.parent.mkdir(exist_ok=True)
        cache.write_bytes(content)
    files.append(File.generated(config, SITE_PATH, content=content))
    return files


def _download() -> bytes:
    with urllib.request.urlopen(URL, timeout=30) as response:
        return response.read()
