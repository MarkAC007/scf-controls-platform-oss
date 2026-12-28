# SPDX-License-Identifier: AGPL-3.0-only
"""Registers as spreadsheets: what every register's import and export share.

A register (``services.registers``) says which columns it has and what a row
means. This module does the rest: reads an uploaded ``.xlsx`` or ``.csv`` into
rows, writes the ``.xlsx`` a person downloads, and holds the plan a preview
shows and a confirm carries out.

The file is untrusted. It is held to a size, a last row and a last column, and
none of the three is taken from the file. Each file also has one allowance of
tags, characters and time. A workbook goes through the evidence readers'
container check before a parser sees it, and then only the parts an import
needs are read, once each. Values are read and formulas never evaluated,
and columns are found by heading. An export writes text that could be taken for
a formula with an apostrophe in front, and an import takes that apostrophe off
again.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import posixpath
import re
import time
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Iterable, Optional, Sequence
from uuid import UUID

from services.evidence_readers import (
    ContainerLimits,
    EvidenceReadError,
    safe_office_container,
)

XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

#: The largest file an import reads.
MAX_FILE_BYTES = 2 * 1024 * 1024
#: The most rows under the headings, and the most columns, an import reads.
#: Empty ones count: a file of a kilobyte can name row four million.
MAX_ROWS = 2_000
MAX_COLUMNS = 100
#: What a workbook of that size may unpack to. One sheet is one XML part.
_WORKBOOK_LIMITS = ContainerLimits(
    max_members=500,
    max_unpacked=24 * 1024 * 1024,
    max_xml_part=8 * 1024 * 1024,
)
#: The most tags in the parts of a workbook an import reads. Size alone does
#: not bound the work: eight megabytes hold two million empty tags. The widest
#: register at its full 2,000 rows has about 220,000.
_MAX_TAGS = 500_000
#: The most characters the cells of a file hold between them, counted each time
#: a cell uses them: a workbook stores a repeated text once, and any number of
#: cells can point to it. As many as one part can hold, so an exported file,
#: which spells every text out in one part, never meets this limit first.
_MAX_CHARACTERS = _WORKBOOK_LIMITS.max_xml_part
#: The longest one file is read for, in seconds of the reader's own work.
_MAX_SECONDS = 2
#: The longest number format a spreadsheet program accepts.
_MAX_NUMBER_FORMAT = 255
#: The most characters a spreadsheet cell holds.
_CELL_HOLDS = 32_767
#: Longer text is exported cut to this length, and an import refuses to write
#: the cut text back.
MAX_CELL_TEXT = 32_000

#: Characters a workbook cannot hold.
_UNWRITABLE = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
#: Text a spreadsheet program could take for a formula, and the same text once
#: it is protected. Text that already starts with apostrophes gains one more,
#: so taking one off always gives back exactly what was stored.
_LOOKS_LIKE_FORMULA = re.compile(r"'*[=+\-@]")
_PROTECTED = re.compile(r"'+[=+\-@]")


class RegisterFileError(Exception):
    """The file cannot be used. The message is safe to show to a person."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


# ---------------------------------------------------------------------------
# Columns and values
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Column:
    """One column of a register: its heading, and the field it reads and writes."""

    heading: str
    field: str
    #: text, date, whole, amount, yes_no or choice.
    kind: str = "text"
    #: The heading must be in an imported file.
    required: bool = False
    choices: tuple = ()
    #: The field must always hold a value, so a blank cell leaves it alone.
    #: Everywhere else a blank cell clears the field.
    blank_keeps: bool = False


def clean_text(value: Any) -> str:
    """Text as a cell can hold it. Both sides of a comparison go through this."""
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    return _UNWRITABLE.sub("", text).strip()


def protect(text: str) -> str:
    """Put an apostrophe before text that could be read as a formula."""
    return f"'{text}" if _LOOKS_LIKE_FORMULA.match(text) else text


def unprotect(text: str) -> str:
    """Take off the apostrophe :func:`protect` added."""
    return text[1:] if _PROTECTED.match(text) else text


def to_cell(value: Any) -> Any:
    """A stored value as the export writes it."""
    if value is None:
        return None
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if isinstance(value, int):
        return value
    if isinstance(value, (Decimal, float)):
        return float(value)
    if isinstance(value, date):
        # A workbook has no dates before 1900.
        return value if value.year >= 1900 else value.isoformat()
    return protect(clean_text(value)[:MAX_CELL_TEXT]) or None


def cell_text(raw: Any) -> str:
    """A cell as plain text, whichever program and format it came from."""
    if raw is None:
        return ""
    if isinstance(raw, bool):
        return "Yes" if raw else "No"
    if isinstance(raw, datetime):
        midnight = (raw.hour, raw.minute, raw.second, raw.microsecond) == (0, 0, 0, 0)
        return raw.date().isoformat() if midnight else raw.isoformat(sep=" ")
    if isinstance(raw, date):
        return raw.isoformat()
    if isinstance(raw, float) and raw.is_integer():
        return str(int(raw))
    return unprotect(clean_text(raw))


def shown(value: Any) -> str:
    """A stored value as the preview shows it: what its exported cell says."""
    return cell_text(to_cell(value))


def parse_value(column: Column, text: str) -> Any:
    """The value a cell stands for, or ``ValueError`` with a plain reason."""
    if not text:
        return None
    if column.kind == "date":
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
            try:
                return date.fromisoformat(text)
            except ValueError:
                pass
        raise ValueError(f"{column.heading} must be a date written like 2026-12-31.")
    if column.kind == "whole":
        if re.fullmatch(r"-?\d{1,9}", text):
            return int(text)
        raise ValueError(f"{column.heading} must be a whole number.")
    if column.kind == "amount":
        if not re.fullmatch(r"-?\d+(\.\d+)?", text):
            raise ValueError(f"{column.heading} must be a number with no currency sign or commas.")
        amount = Decimal(text)
        if abs(amount) >= Decimal(10) ** 10:
            raise ValueError(f"{column.heading} is too large.")
        return amount.quantize(Decimal("0.01"))
    if column.kind == "yes_no":
        answer = {"yes": True, "true": True, "no": False, "false": False}.get(text.lower())
        if answer is None:
            raise ValueError(f"{column.heading} must be Yes or No.")
        return answer
    if column.kind == "choice":
        choice = re.sub(r"[\s-]+", "_", text.lower())
        if choice not in column.choices:
            raise ValueError(f"{column.heading} must be one of: {', '.join(column.choices)}.")
        return choice
    return text


# ---------------------------------------------------------------------------
# Reading an uploaded file
# ---------------------------------------------------------------------------

@dataclass
class SheetRow:
    """One row under the headings: its number in the file, and its cells by field.

    A column the file does not have is absent from ``cells``, which is how an
    import tells "not mentioned" from "left blank".
    """

    number: int
    cells: dict
    problems: list = field(default_factory=list)


class _Allowance:
    """What is left of the tags, characters and time that one file may use.

    Time is the reading thread's own work and not the clock, so a busy server
    refuses the same files as an idle one.
    """

    def __init__(self):
        self._tags, self._characters = _MAX_TAGS, _MAX_CHARACTERS
        self._stop_at = time.thread_time() + _MAX_SECONDS

    def use(self, tags: int = 0, characters: int = 0) -> None:
        self._tags -= tags
        self._characters -= characters
        if self._tags < 0:
            raise RegisterFileError(
                "This workbook holds more than an import reads. Copy the register's rows into a new workbook, "
                "as values, and import that.", 413,
            )
        if self._characters < 0:
            raise RegisterFileError(
                f"The cells of this file hold more than {_MAX_CHARACTERS // 10**6} million characters between them, "
                "the most an import reads. Split it into smaller files: records a file leaves out are not "
                "touched.", 413,
            )
        if time.thread_time() > self._stop_at:
            raise RegisterFileError(
                "This file takes too long to read. Copy the register's rows into a new workbook, as values, and "
                "import that. If that is refused too, split it into smaller files.", 413,
            )


def read_rows(data: bytes, filename: str, columns: Sequence[Column]) -> list:
    """The rows of an uploaded file. Blocking: call it off the event loop."""
    if not data:
        raise RegisterFileError("The file is empty.")
    if len(data) > MAX_FILE_BYTES:
        raise RegisterFileError(
            f"The file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB, the most an import reads.", 413
        )
    name, allowance = (filename or "").lower(), _Allowance()
    if name.endswith(".xlsx"):
        rows = _counted(_xlsx_rows(data, allowance), allowance)
    elif name.endswith(".csv"):
        rows = _counted(_csv_rows(data), allowance)
    else:
        raise RegisterFileError("Choose an .xlsx or .csv file.")

    first, heading_cells = next(rows, (1, []))
    if first != 1:
        heading_cells = []
    by_position = _match_headings([text for text, _ in heading_cells], columns)

    result = []
    for number, cells in rows:
        if not any(problem or text for text, problem in cells):
            continue
        row = SheetRow(number, {column.field: "" for column in by_position.values()})
        for position, (text, problem) in enumerate(cells):
            column = by_position.get(position)
            if column is None:
                if text:
                    raise RegisterFileError(
                        f"Row {number} has a value in column {position + 1}, which has no heading. "
                        "Give the column a heading or remove it."
                    )
                continue
            row.cells[column.field] = text
            if problem:
                row.problems.append(f"{column.heading} {problem}")
        result.append(row)
    if not result:
        raise RegisterFileError("The file has no rows under its headings.")
    return result


def _match_headings(found: list, columns: Sequence[Column]) -> dict:
    """Column by position. Refuses unknown, repeated and missing headings by name."""
    known = {" ".join(c.heading.lower().split()): c for c in columns}
    by_position, unknown, repeated = {}, [], []
    for position, heading in enumerate(found):
        if not heading:
            continue
        column = known.get(" ".join(heading.lower().split()))
        if column is None:
            unknown.append(heading[:60])
        elif column in by_position.values():
            repeated.append(column.heading)
        else:
            by_position[position] = column
    missing = [c.heading for c in columns if c.required and c not in by_position.values()]
    problems = []
    if unknown:
        more = f" and {len(unknown) - 5} more" if len(unknown) > 5 else ""
        problems.append(f"Headings this register does not have: {', '.join(unknown[:5])}{more}.")
    if repeated:
        problems.append(f"Headings used more than once: {', '.join(repeated)}.")
    if missing:
        problems.append(f"Missing headings: {', '.join(missing)}.")
    if problems:
        problems.append(
            "The first row must hold the register's headings. Download the empty template to see them."
        )
        raise RegisterFileError(" ".join(problems))
    return by_position


def _counted(rows: Iterable, allowance: _Allowance) -> Iterable:
    """The same rows, each one taken from the file's allowance before it is used."""
    for number, cells in rows:
        allowance.use(characters=sum(len(text) for text, _ in cells))
        yield number, cells


def _check_length(text: str) -> str:
    """The text of one cell, refused before any work on it if a cell could not hold it."""
    if len(text) > _CELL_HOLDS:
        raise RegisterFileError(
            f"This file has a cell of more than {_CELL_HOLDS:,} characters, the most a spreadsheet cell holds. "
            "Shorten the text and import the file again.", 413,
        )
    return text


def _check_place(row: int, column: int = 1) -> None:
    """Refuse a file at the first row or column past what an import reads."""
    if row > MAX_ROWS + 1:
        raise RegisterFileError(
            f"The file goes past {MAX_ROWS:,} rows under its headings, the most an import reads. Empty rows count. "
            "Delete the empty rows below your records, or split the file: records a file leaves out are not touched.",
            413,
        )
    if column > MAX_COLUMNS:
        raise RegisterFileError(
            f"Row {row} goes past {MAX_COLUMNS} columns, the most an import reads. Empty columns count. "
            "Delete the columns to the right of the register's own.", 413,
        )


def _csv_rows(data: bytes) -> Iterable:
    """``(row number, [(text, problem)])`` for each row of a CSV file."""
    if data.startswith(b"PK\x03\x04") or b"\x00" in data:
        raise RegisterFileError("This file is named .csv but is not a CSV text file.")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise RegisterFileError(
            "This CSV file is not saved as UTF-8 text. Save it as \"CSV UTF-8\" or as .xlsx."
        ) from exc
    try:
        for number, record in enumerate(csv.reader(io.StringIO(text, newline="")), start=1):
            _check_place(number, len(record))
            if number == 1 and len(record) == 1:
                for mark, name in ((";", "semicolons"), ("\t", "tabs")):
                    if mark in record[0]:
                        raise RegisterFileError(
                            "The values in a CSV file must be separated by commas. This file separates them "
                            f"with {name}. Save it again with commas, or as .xlsx."
                        )
            yield number, [(cell_text(_check_length(value)), None) for value in record]
    except csv.Error as exc:
        raise RegisterFileError("This file could not be read as CSV.") from exc


def _xlsx_rows(data: bytes, allowance: _Allowance) -> Iterable:
    """``(row number, [(text, problem)])`` for each row of a workbook's first sheet.

    The sheet is read here and not by openpyxl, which is made for trusted
    files: it fills in every row and cell a sheet skips, and builds an object
    for every style, string and sheet a workbook declares, so a few kilobytes
    can keep it busy for minutes. Only its small helpers are used, such as the
    one that turns a serial number into a date.
    """
    try:
        safe = safe_office_container(data, "Excel workbook", _WORKBOOK_LIMITS, refuse_entities=True)
    except EvidenceReadError as exc:
        raise RegisterFileError(str(exc)) from exc
    try:
        with zipfile.ZipFile(io.BytesIO(safe)) as archive:
            yield from _sheet_rows(*_open_first_sheet(_Parts(archive, allowance), allowance))
    except (KeyError, ValueError, TypeError, IndexError, AttributeError, SyntaxError, OverflowError,
            OSError, zipfile.BadZipFile) as exc:
        raise RegisterFileError("This file is named .xlsx but could not be read as an Excel workbook.") from exc


_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_REL_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_ROW, _CELL, _VALUE, _FORMULA, _INLINE = (_MAIN + tag for tag in ("row", "c", "v", "f", "is"))
_DATA, _TEXT, _RUN = _MAIN + "sheetData", _MAIN + "t", _MAIN + "r"
_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'


class _Parts:
    """The parts of a checked workbook, read whole, within the file's allowance."""

    def __init__(self, archive: zipfile.ZipFile, allowance: _Allowance):
        self._archive = archive
        self._names = frozenset(archive.namelist())
        self._allowance = allowance

    def read(self, name: str) -> bytes:
        # Office parts are UTF-8 or UTF-16. A parser would believe a part that
        # names another encoding, and the two checks below would see no tags.
        raw = self._archive.read(name)
        part = raw.decode("utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
        if part.startswith("<?xml"):
            part = part.partition("?>")[2]
        self._allowance.use(tags=part.count("<"))
        # A document type can give every tag attributes the file never spells out.
        if "<!DOCTYPE" in part:
            raise RegisterFileError(
                "This workbook declares a document type. Office does not write these and they are not read. "
                "Open the file in its own application and save a fresh copy."
            )
        return (_DECLARATION + part).encode("utf-8")

    def related(self, name: str) -> dict:
        """``{id: (kind, part name)}`` for the parts that ``name`` points to and the file has."""
        from openpyxl.xml.functions import fromstring

        folder, base = posixpath.split(name)
        found = {}
        links = fromstring(self.read(posixpath.join(folder, "_rels", f"{base}.rels")))
        for link in links.iterfind("{*}Relationship"):
            target = posixpath.normpath(posixpath.join("/", folder, link.get("Target"))).lstrip("/")
            if target in self._names:
                found[link.get("Id")] = (link.get("Type").rpartition("/")[2], target)
        return found


def _open_first_sheet(parts: _Parts, allowance: _Allowance) -> tuple:
    """The first worksheet, and what its cells refer to: strings, date styles, first day."""
    from openpyxl.utils.datetime import MAC_EPOCH, WINDOWS_EPOCH
    from openpyxl.xml.functions import fromstring

    def of_kind(links: Iterable, kind: str) -> Optional[str]:
        return next((name for found, name in links if found == kind), None)

    name = of_kind(parts.related("").values(), "officeDocument")
    workbook, related = fromstring(parts.read(name)), parts.related(name)
    if workbook.tag != f"{_MAIN}workbook":
        raise ValueError("not a workbook")
    sheets = (related.get(sheet.get(_REL_ID)) for sheet in workbook.iterfind(f"{_MAIN}sheets/{_MAIN}sheet"))
    sheet = of_kind(filter(None, sheets), "worksheet")
    if sheet is None:
        raise RegisterFileError("This workbook has no sheet.")
    strings, styles = of_kind(related.values(), "sharedStrings"), of_kind(related.values(), "styles")
    properties = workbook.find(f"{_MAIN}workbookPr")
    from_1904 = properties is not None and properties.get("date1904") in ("1", "true")
    return (
        parts.read(sheet),
        # Made ready here, once each: any number of cells can name one string.
        # What is taken out is the escape openpyxl writes before text that
        # looks like an escape.
        [
            cell_text(_text(item).replace("x005F_", ""))
            for item in fromstring(parts.read(strings)).iterfind(f"{_MAIN}si")
        ] if strings else [],
        _date_styles(parts.read(styles), allowance) if styles else {},
        MAC_EPOCH if from_1904 else WINDOWS_EPOCH,
    )


def _date_styles(part: bytes, allowance: _Allowance) -> dict:
    """``{cell style: whether it shows a length of time}``, for the styles that show dates and times."""
    from openpyxl.styles.numbers import BUILTIN_FORMATS, is_date_format, is_timedelta_format
    from openpyxl.xml.functions import fromstring

    styles = fromstring(part)
    formats = dict(BUILTIN_FORMATS)
    for entry in styles.iterfind(f"{_MAIN}numFmts/{_MAIN}numFmt"):
        formats[int(entry.get("numFmtId"))] = entry.get("formatCode")[:_MAX_NUMBER_FORMAT]
    kinds, found = {}, {}
    for style, entry in enumerate(styles.iterfind(f"{_MAIN}cellXfs/{_MAIN}xf")):
        number = int(entry.get("numFmtId", 0))
        if number not in kinds:
            allowance.use()
            code = formats.get(number)
            kinds[number] = is_timedelta_format(code) if is_date_format(code) else None
        if kinds[number] is not None:
            found[style] = kinds[number]
    return found


def _sheet_rows(sheet: bytes, strings: list, date_styles: dict, epoch: datetime) -> Iterable:
    """The rows of a sheet, stopping at the first tag past the last row or column."""
    from openpyxl.utils.cell import coordinate_to_tuple
    from openpyxl.xml.functions import iterparse

    row, column, cells = 0, 0, []
    for event, element in iterparse(io.BytesIO(sheet), events=("start", "end")):
        if element.tag == _CELL:
            if event == "start":
                place = element.get("r")
                column = coordinate_to_tuple(place)[1] if place else len(cells) + 1
                _check_place(row, column)
                _check_order(column > len(cells))
            else:
                cells.extend([("", None)] * (column - 1 - len(cells)))
                cells.append(_read_cell(element, strings, date_styles, epoch))
                element.clear()
        elif element.tag == _ROW:
            if event == "start":
                previous, row, cells = row, int(element.get("r", row + 1)), []
                _check_place(row)
                _check_order(row > previous)
            else:
                yield row, cells
                element.clear()
        elif element.tag == _DATA and event == "end":
            return


def _check_order(ascending: bool) -> None:
    if not ascending:
        raise RegisterFileError(
            "The rows or cells of this workbook are not stored in order, so some would be missed. "
            "Open it in a spreadsheet program, save a fresh copy, and import that."
        )


def _text(item) -> str:
    """The text of a string, plain or in formatted runs, without its phonetic guide."""
    return _check_length("".join(
        (part.text if part.tag == _TEXT else part.findtext(_TEXT)) or ""
        for part in item if part.tag in (_TEXT, _RUN)
    ))


def _read_cell(cell, strings: list, date_styles: dict, epoch: datetime) -> tuple:
    """``(text, problem)``: a formula's saved result, never the formula."""
    kind = cell.get("t", "n")
    if kind == "inlineStr":
        item = cell.find(_INLINE)
        return ("" if item is None else cell_text(_text(item))), None
    raw = _check_length(cell.findtext(_VALUE) or "")
    if not raw:
        if cell.find(_FORMULA) is not None:
            return "", "holds a formula with no saved result. Replace it with the value."
        return "", None
    if kind == "e":
        return "", f"holds a spreadsheet error ({raw[:20]})."
    if kind == "s":
        place = int(raw)
        if place < 0:
            raise IndexError(place)
        return strings[place], None
    if kind == "b":
        return cell_text(bool(int(raw))), None
    if kind == "d":
        from openpyxl.utils.datetime import from_ISO8601

        return cell_text(from_ISO8601(raw)), None
    if kind != "n":
        return cell_text(raw), None
    number = float(raw) if any(mark in raw for mark in ".eE") else int(raw)
    style = int(cell.get("s", 0))
    if style in date_styles:
        from openpyxl.utils.datetime import from_excel

        try:
            number = from_excel(number, epoch, timedelta=date_styles[style])
        except (OverflowError, ValueError):
            return "", "holds a date a spreadsheet cannot show."
    return cell_text(number), None


# ---------------------------------------------------------------------------
# Writing a workbook
# ---------------------------------------------------------------------------

def build_workbook(title: str, columns: Sequence[Column], records: Iterable[dict]) -> bytes:
    """An ``.xlsx`` of one sheet. Blocking: call it off the event loop."""
    import openpyxl
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.styles import Alignment, Font
    from openpyxl.utils import get_column_letter

    workbook = openpyxl.Workbook(write_only=True)
    sheet = workbook.create_sheet(title)
    sheet.freeze_panes = "A2"
    for position, column in enumerate(columns, start=1):
        sheet.column_dimensions[get_column_letter(position)].width = max(16, len(column.heading) + 4)

    def cell(value, **style):
        made = WriteOnlyCell(sheet, value=value)
        if isinstance(value, str):
            # openpyxl types text that starts with "=" as a formula. Nothing
            # here is one.
            made.data_type = "s"
        elif isinstance(value, date):
            made.number_format = "yyyy-mm-dd"
        for name, setting in style.items():
            setattr(made, name, setting)
        return made

    top = Alignment(vertical="top")
    sheet.append([cell(column.heading, font=Font(bold=True)) for column in columns])
    for record in records:
        sheet.append([cell(to_cell(record.get(column.field)), alignment=top) for column in columns])
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()


# ---------------------------------------------------------------------------
# The plan: what a preview shows and a confirm writes
# ---------------------------------------------------------------------------

NEW, CHANGED, UNCHANGED, REFUSED = "new", "changed", "unchanged", "refused"


@dataclass
class Change:
    heading: str
    old: str
    new: str


@dataclass
class PlannedRow:
    """What an import would do with one row of the file."""

    number: int
    #: The record as a person would name it.
    key: str
    outcome: str
    reason: Optional[str] = None
    changes: list = field(default_factory=list)
    #: The existing record and the values to write. For the register's own use.
    record: Any = None
    values: dict = field(default_factory=dict)

    def public(self) -> dict:
        return {
            "row": self.number,
            "key": self.key,
            "outcome": self.outcome,
            "reason": self.reason,
            "changes": [{"field": c.heading, "old": c.old, "new": c.new} for c in self.changes],
        }


def refused(row: SheetRow, key: str, *reasons: str) -> PlannedRow:
    return PlannedRow(row.number, key[:120], REFUSED, reason=" ".join(reasons))


def totals(plan: Sequence[PlannedRow]) -> dict:
    counts = {outcome: 0 for outcome in (NEW, CHANGED, UNCHANGED, REFUSED)}
    for row in plan:
        counts[row.outcome] += 1
    return {"rows": len(plan), **counts}


def file_digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def plan_digest(register_key: str, org_id: UUID, plan: Sequence[PlannedRow]) -> str:
    """A digest of everything the plan says and would write.

    It moves when the register does: an old value, a refusal or an outcome
    that is no longer what the person was shown gives another digest.
    """
    content = [register_key, str(org_id)] + [
        [row.public(), {name: str(value) for name, value in row.values.items()}] for row in plan
    ]
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode("utf-8")).hexdigest()
