# Copied from ~/work-chief-of-staff/scripts/secret_scrub.py on 2026-11-17 so Trove does not depend on the work repo.
"""Shared deterministic secret scrubbing for local archive collectors.

The scrubber returns ``(scrubbed_text, replacement_count, literals)``.  The
literal set lets callers redact a credential repeated elsewhere without its
original label.  It is deliberately fail-safe: over-redaction is preferable to
writing a credential into a git-tracked archive.
"""

from __future__ import annotations

import re


REDACTION = "[REDACTED-SECRET]"

# High-signal token formats, redacted anywhere they appear.
_SECRET_FORMATS = [
    re.compile(r"-----BEGIN[ A-Z]*PRIVATE KEY-----.*?-----END[ A-Z]*PRIVATE KEY-----", re.S),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),                       # AWS access key id
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"),             # GitHub token
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),           # Slack token
    re.compile(r"\bsk-proj-[A-Za-z0-9_-]{20,}\b"),             # OpenAI project key
    re.compile(r"\bsk-ant-api03-[A-Za-z0-9_-]{20,}\b"),        # Anthropic API key
    re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),               # GitLab token
    re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"),                    # OpenAI-style key
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b"),  # JWT
    re.compile(r"\beyJ[A-Za-z0-9+/_%=-]{40,}"),                 # base64 JSON payload
]
# Credential-bearing URL parameters (pairing links, OAuth callbacks). The
# 2026-09-02 Orca pairing link carried a deviceToken inside a URL-encoded
# fragment that no label or format rule above could see.
_URL_CREDENTIAL = re.compile(
    r"(?i)([?&#;](?:pairing|code|token|access_token|id_token|refresh_token|auth|"
    r"key|sig|signature|secret|password|otp)=)([^\s&#)\"'\]>]{8,})"
)
# label: value / label = value. Explicit credential labels accept short values;
# weaker labels retain a higher floor to avoid treating ordinary prose as data.
# Labels may be embedded in identifiers such as HERMES_WEBUI_PASSWORD.
_EXPLICIT_SECRET_ASSIGN = re.compile(
    r"(?i)([A-Za-z0-9_.\-]*(?:pass(?:word|phrase|wd)?|passcode|pin|"
    r"otp(?:[\s_-]+code)?|2fa(?:[\s_-]+code)?|verification[\s_-]+code)"
    r"[A-Za-z0-9_.\-]*)\s*[:=]\s*([^\s`\"']{3,})"
)
_SECRET_ASSIGN = re.compile(
    r"(?i)([A-Za-z0-9_.\-]*(?:secret|api[_\s-]?key|access[_\s-]?key|"
    r"client[_\s-]?secret|token|bearer|credential)"
    r"[A-Za-z0-9_.\-]*)\s*[:=]\s*([^\s`\"']{4,})"
)
# A secret-label keyword appearing ON A LINE gates the span redaction below —
# so we only redact a backticked/quoted value when the line is *about* a secret
# (e.g. a "| Password | `value` |" table row). This keeps the scrub from
# nuking ordinary backticked code, kebab-case slugs, paths, and quoted prose.
_SECRET_LABEL_LINE = re.compile(
    r"(?i)\b(pass(?:word|phrase|wd)|secret|api[_\s-]?key|access[_\s-]?key|"
    r"client[_\s-]?secret|token|bearer|credential|private[_\s-]?key|otp|2fa|"
    r"pin|passcode|verification[_\s-]?code)\b"
)
# candidate value spans on such a line: backticked or quoted, >= 8 chars
_SECRET_SPAN = re.compile(r"`([^`\n]{8,})`|\"([^\"\n]{8,})\"|'([^'\n]{8,})'")

# LLM summaries often turn assignments into prose. Requiring an explicit
# connector keeps keyword-only mentions such as "reset-password flow" intact.
_PROSE_SECRET = re.compile(
    r"(?i)\b(?P<keyword>pass(?:word|phrase|wd)?|api[\s_-]?key|access[\s_-]?key|"
    r"client[\s_-]?secret|token|secret|otp(?:[\s_-]+code)?|"
    r"2fa(?:[\s_-]+code)?|verification[\s_-]+code|pin|passcode)\b"
    r"\s+(?:is|was|equals?|reads?)\s*:?\s+"
    r"(?P<value>`[^`\n]+`|\"[^\"\n]+\"|'[^'\n]+'|[^\s]+)"
)


def _looks_secret_value(v):
    """A gated span already sits on a secret-labeled line; decide if it is a
    credential value vs prose/code that merely shares the line. Discriminators:
    secrets contain NO spaces, and carry token structure (a digit or a
    separator). This rejects quoted prose ("100% residential ASO") and bare
    camelCase code identifiers (getServerSideProps) even on a labeled line."""
    v = v.strip().strip("`\"'").strip()
    if len(v) < 8:
        return False
    if " " in v:
        return False  # secrets don't contain spaces — this is prose
    has_digit = any(c.isdigit() for c in v)
    has_sep = ("-" in v) or ("_" in v) or ("." in v)
    return has_digit or has_sep


def _prose_secret_value(match):
    """Return the normalized prose value when it is credential-shaped."""
    raw_value = match.group("value").strip()
    if raw_value == REDACTION:
        return None
    quoted = raw_value[:1] in {"`", '"', "'"} and raw_value[-1:] == raw_value[:1]
    value = raw_value.strip("`\"'").rstrip(".,;!?)]}")
    if len(value) < 4:
        return None
    if quoted:
        return value
    has_digit = any(char.isdigit() for char in value)
    has_separator = any(char in "-_./:@" for char in value)
    has_mixed_case = any(char.islower() for char in value) and any(
        char.isupper() for char in value
    )
    return value if has_digit or has_separator or has_mixed_case else None


def scrub_secrets(s):
    """Redact secrets before text reaches a git-tracked raw layer.

    Returns ``(scrubbed, count, literals)`` where ``literals`` is the set of raw
    values redacted, for cross-redaction by the caller.

    Five tiers: (0) credential-bearing URL parameters; (1) known token formats
    anywhere; (2) label=value / label: value assignments; (3) backticked/quoted values, but only on a line that names a
    secret; (4) prose credentials with an explicit connector, where the whole
    line is redacted. Tier 4 is intentionally fail-safe because LLM-written
    summaries can transcribe an on-screen credential as ordinary prose.
    """
    if not s:
        return s, 0, set()
    count = 0
    literals = set()  # raw secret values redacted, for cross-redaction elsewhere

    # Run the prose tier first: later tiers replace only the value, which would
    # hide the evidence that this was an LLM-written phrase whose whole line
    # must be removed.
    prose_out = []
    for line in s.split("\n"):
        prose_match = _PROSE_SECRET.search(line)
        value = _prose_secret_value(prose_match) if prose_match else None
        if value:
            count += 1
            literals.add(value)
            line = REDACTION
        prose_out.append(line)
    s = "\n".join(prose_out)

    def _url_repl(m):
        literals.add(m.group(2))
        return m.group(1) + REDACTION

    s, n = _URL_CREDENTIAL.subn(_url_repl, s)
    count += n

    for rx in _SECRET_FORMATS:
        for m in rx.finditer(s):
            literals.add(m.group(0))
        s, n = rx.subn(REDACTION, s)
        count += n

    def _assign_repl(m):
        literals.add(m.group(2))
        return f"{m.group(1)}: {REDACTION}"

    for rx in (_EXPLICIT_SECRET_ASSIGN, _SECRET_ASSIGN):
        s, n = rx.subn(_assign_repl, s)
        count += n

    def _span_repl(m):
        nonlocal count
        val = next(g for g in m.groups() if g is not None)
        if _looks_secret_value(val):
            count += 1
            literals.add(val)
            return REDACTION
        return m.group(0)

    out = []
    for line in s.split("\n"):
        if _SECRET_LABEL_LINE.search(line):
            line = _SECRET_SPAN.sub(_span_repl, line)
        out.append(line)
    return "\n".join(out), count, literals
