from __future__ import annotations

import json
from http import HTTPStatus

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

PROBLEM_CONTENT_TYPE = "application/problem+json"
_STATUSES = frozenset(s.value for s in HTTPStatus)


class ProblemException(Exception):
    """RFC 9457 problem+json error (SPECS §1)."""

    def __init__(
        self,
        status: int,
        title: str,
        detail: str | None = None,
        type_: str = "about:blank",
        **extra: object,
    ) -> None:
        self.status = status
        self.title = title
        self.detail = detail
        self.type = type_
        self.extra = extra
        super().__init__(detail or title)


def _as_text(value: object) -> str:
    """`detail` is always a string (RFC 9457 §3.1.4): a structured value is rendered as JSON."""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, default=str, sort_keys=True)
    except (TypeError, ValueError):
        return str(value)


def _problem(
    status: int, title: str, detail: object | None, type_: str, **extra: object
) -> JSONResponse:
    body: dict[str, object] = {"type": type_, "title": title, "status": status}
    if detail:
        body["detail"] = _as_text(detail)
    body.update(extra)
    return JSONResponse(body, status_code=status, media_type=PROBLEM_CONTENT_TYPE)


def register_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ProblemException)
    async def _handle_problem(_: Request, exc: ProblemException) -> JSONResponse:
        return _problem(exc.status, exc.title, exc.detail, exc.type, **exc.extra)

    @app.exception_handler(StarletteHTTPException)
    async def _handle_http(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        if isinstance(exc.detail, str):
            return _problem(exc.status_code, exc.detail, None, "about:blank")
        # A structured detail: the status phrase as the title, the detail rendered as text.
        title = HTTPStatus(exc.status_code).phrase if exc.status_code in _STATUSES else "Error"
        return _problem(exc.status_code, title, exc.detail, "about:blank")

    @app.exception_handler(RequestValidationError)
    async def _handle_validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        # Pydantic v2 puts the raw exception in `ctx` for custom-validator errors; coerce it to a
        # string so the problem+json body stays serializable.
        errors = []
        for e in exc.errors():
            ctx = e.get("ctx")
            if ctx:
                e = {
                    **e,
                    "ctx": {k: (str(v) if isinstance(v, Exception) else v) for k, v in ctx.items()},
                }
            # A custom validator's message reads "Value error, <ours>": the prefix is Pydantic's
            # wording, not ours, and the front shows `msg` as the field's message.
            msg = e.get("msg")
            if isinstance(msg, str) and msg.startswith("Value error, "):
                e = {**e, "msg": msg.removeprefix("Value error, ")}
            errors.append(e)
        return _problem(
            422,
            "Validation error",
            "Request payload failed validation.",
            "about:blank",
            errors=errors,
        )
