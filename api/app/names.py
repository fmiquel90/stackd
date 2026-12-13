"""Name rules shared by the request schemas (SPECS §1): one place, so a stack, an environment and a
tier can never disagree on what a name may contain, nor a variable on what Terraform accepts.

Applied to what a request *writes*: a create, or a rename to a different name. A row that predates
a rule keeps its name, and a PATCH that sends it back unchanged is not refused (the front sends
the whole form).
"""

from __future__ import annotations

import re

from fastapi.exceptions import RequestValidationError

# The tier catalog's rule (§2.4): lowercase letters, digits and `-`, starting alphanumeric — no
# `:` (the OIDC `sub` delimiter, §10.2), no `/` (the `stack/env` label), no whitespace (URLs).
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
SLUG_MAX = 63
SLUG_MESSAGE = (
    "must be lowercase letters, digits and '-', starting with a letter or a digit "
    f"(at most {SLUG_MAX} characters)"
)

# A Terraform identifier (variable names): a letter or `_`, then letters, digits, `_` and `-`.
# Injected as `TF_VAR_<name>` / an env var name, so anything else breaks the run, not the save.
VARIABLE_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")
VARIABLE_NAME_MESSAGE = (
    "must be a valid Terraform identifier: a letter or '_', then letters, digits, '_' or '-'"
)


def check_slug(value: str) -> str:
    """A pydantic field validator body: the value, or a ValueError naming the rule."""
    if len(value) > SLUG_MAX or not SLUG_RE.match(value):
        raise ValueError(f"name {SLUG_MESSAGE}")
    return value


def check_variable_name(value: str) -> str:
    if not VARIABLE_NAME_RE.match(value):
        raise ValueError(f"name {VARIABLE_NAME_MESSAGE}")
    return value


def refuse_field(field: str, message: str, value: object) -> RequestValidationError:
    """The 422 a failed body validator answers (RFC 9457, `errors[]` located at `body.<field>`),
    for a rule checked in a route — e.g. only when a PATCH actually renames."""
    return RequestValidationError(
        [{"type": "value_error", "loc": ("body", field), "msg": message, "input": value}]
    )


def check_rename(field: str, new: str | None, current: str) -> None:
    """A PATCH's name: checked only when it changes (an existing row keeps a legacy name)."""
    if new is None or new == current:
        return
    if len(new) > SLUG_MAX or not SLUG_RE.match(new):
        raise refuse_field(field, f"Value error, name {SLUG_MESSAGE}", new)
