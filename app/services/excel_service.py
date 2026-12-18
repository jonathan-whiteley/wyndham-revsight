"""Excel export: Pivot (as shown in the app), Data (flat) and Query (provenance) sheets."""

import io
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter


HEADER_FILL = PatternFill("solid", fgColor="016FB7")
HEADER_FONT = Font(bold=True, color="FFFFFF")
GROUP_FONT = Font(bold=True)

# Same rules as the app's columnKind (app/frontend/src/lib/format.ts), so Excel matches the screen.
INDEX = re.compile(r"(^|_)(rgi|mpi|ari)(_|$)")
PERCENT = re.compile(r"(occupancy|occ$|_pct|pct_|percent|share)")
COUNT = re.compile(r"^(no|num|n|count|missing)_|_(count|cnt)$|(^|_)(rooms|sites|stores|transactions|orders)(_|$)")
MONEY = re.compile(r"(revpar|adr|revenue|(^|_)rev(_|$)|rate|sales|cost|profit|amount|dollars|spend)")
CURRENCY_FMT = '"$"#,##0.00'


def norm_name(col: str) -> str:
    """NetSales, net_sales and "Net Sales" all become net_sales."""
    n = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", col).lower()
    return re.sub(r"[^a-z0-9]+", "_", n).strip("_")


def percent_scale(values: List[Any]) -> int:
    """100 when a percent column holds fractions (0.873), 1 when it holds points (87.3). Decided per column."""
    seen = False
    for v in values:
        x = to_cell(v)
        if isinstance(x, (int, float)):
            if abs(x) > 1.5:
                return 1
            seen = True
    return 100 if seen else 1


def number_format(col: str, values: Optional[List[Any]] = None) -> Optional[str]:
    n = norm_name(col)
    if INDEX.search(n):
        return "0.0"
    if PERCENT.search(n) or (not MONEY.search(n) and "change" in n):
        # Fractions use Excel's % (x100); points are already x100, so only append the sign.
        return "0.0%" if percent_scale(values or []) == 100 else '0.0"%"'
    if not COUNT.search(n) and MONEY.search(n):
        return CURRENCY_FMT
    return None


def to_cell(v: Any) -> Any:
    """Genie returns every value as a string; store numbers as numbers so Excel can sum them."""
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return v
    s = str(v)
    try:
        return int(s) if s.lstrip("-").isdigit() else float(s)
    except ValueError:
        return s


def _style_header(ws, row: int, ncols: int):
    for c in range(1, ncols + 1):
        cell = ws.cell(row=row, column=c)
        cell.fill, cell.font = HEADER_FILL, HEADER_FONT
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)


def _autofit(ws, max_width: int = 48):
    for col in ws.columns:
        width = max((len(str(c.value)) for c in col if c.value is not None), default=8)
        ws.column_dimensions[get_column_letter(col[0].column)].width = min(max_width, max(10, width + 2))


def write_pivot(ws, pivot: Dict[str, Any]):
    """Write the pivot exactly as the app computed it: header row + body rows (+ optional totals)."""
    header: List[str] = pivot["header"]
    ws.append(header)
    _style_header(ws, 1, len(header))
    n_row_fields = len(pivot.get("rows", [])) or 1
    # Per value column: with several measures the header ends in " · <measure>", else it's the one measure.
    values = pivot.get("values", []) or [pivot.get("value_label", "")]
    body = pivot["body"]
    fmts = [
        number_format(h.split(" · ")[-1] if len(values) > 1 else values[0], [r[n_row_fields + i] for r in body if len(r) > n_row_fields + i])
        for i, h in enumerate(header[n_row_fields:])
    ]
    for r in pivot["body"]:
        ws.append([to_cell(v) for v in r])
    if pivot.get("totals"):
        ws.append([to_cell(v) for v in pivot["totals"]])
        for c in ws[ws.max_row]:
            c.font = GROUP_FONT
    for row in ws.iter_rows(min_row=2, min_col=n_row_fields + 1):
        for c, fmt in zip(row, fmts):
            if fmt and isinstance(c.value, (int, float)):
                c.number_format = fmt
    ws.freeze_panes = ws.cell(row=2, column=n_row_fields + 1)
    _autofit(ws)


def write_data(ws, columns: List[str], rows: List[List[Any]]):
    ws.append(columns)
    _style_header(ws, 1, len(columns))
    for r in rows:
        ws.append([to_cell(v) for v in r])
    for i, col in enumerate(columns, start=1):
        fmt = number_format(col, [r[i - 1] for r in rows if len(r) >= i])
        if fmt:
            for (c,) in ws.iter_rows(min_row=2, min_col=i, max_col=i):
                if isinstance(c.value, (int, float)):
                    c.number_format = fmt
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions
    _autofit(ws)


def write_query(ws, question: str, sql: str, agent_name: str, data_as_of: str, row_count: int, truncated: bool, source: str):
    meta = [
        ("Question", question),
        ("Genie agent", agent_name),
        ("Generated at (UTC)", datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")),
        ("Data as of", data_as_of),
        ("Rows exported", row_count),
        ("Truncated", "Yes: Genie returned a partial result" if truncated else "No"),
        ("Source", source),
        ("SQL", sql),
    ]
    for k, v in meta:
        ws.append([k, v])
        ws.cell(row=ws.max_row, column=1).font = GROUP_FONT
    ws.column_dimensions["A"].width = 22
    ws.column_dimensions["B"].width = 110
    for row in ws.iter_rows(min_col=2, max_col=2):
        for c in row:
            c.alignment = Alignment(wrap_text=True, vertical="top")


def export_to_excel(question: str, sql: str, agent_name: str, columns: List[str], rows: List[List[Any]],
                    data_as_of: str, pivot_spec: Optional[Dict[str, Any]] = None, truncated: bool = False,
                    source: str = "") -> io.BytesIO:
    wb = Workbook()
    first = wb.active
    if pivot_spec and pivot_spec.get("header") and pivot_spec.get("body"):
        first.title = "Pivot"
        write_pivot(first, pivot_spec)
        data_ws = wb.create_sheet("Data")
    else:
        first.title = "Data"
        data_ws = first
    write_data(data_ws, columns, rows)
    write_query(wb.create_sheet("Query"), question, sql, agent_name, data_as_of, len(rows), truncated, source)
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf
