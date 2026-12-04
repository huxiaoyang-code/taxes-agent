"""保留文字 PDF 的表格、合并范围和表格外的原文位置。页码与表内行号从 1 起。"""
from bisect import bisect_left
import io
import json
import sys

import pdfplumber
from pdfplumber.utils import chars_to_textmap


def source_rows(table):
    xs = sorted({cell[0] for cell in table.cells})
    ys = sorted({cell[1] for cell in table.cells})
    result = []
    for i, (original, values) in enumerate(zip(table.rows, table.extract())):
        bounds = [table.bbox[0], ys[i], table.bbox[2], ys[i + 1] if i + 1 < len(ys) else table.bbox[3]]
        row = {"location": {"page": table.page.page_number, "row": i + 1, "bbox": bounds, "unit": "pt"},
               "cells": [value or "" for value in values]}
        horizontal, vertical, blanks = {}, {}, []
        for j, rect in enumerate(original.cells):
            if rect is None:
                continue
            right, bottom = bisect_left(xs, rect[2]) - 1, bisect_left(ys, rect[3]) - 1
            if right > j:
                horizontal[j] = right
            if bottom > i:
                vertical[j] = bottom
            if not values[j]:
                blanks.append(j)
        if horizontal:
            row["mergedColumnEnds"] = horizontal
        if vertical:
            row["mergedRowEnds"] = vertical
        if blanks:
            row["blankColumns"] = blanks
        result.append(row)
    return result


def margin_rows(page, bounds):
    # 旋转的页边文字有自己的书写方向，不能同水平正文拼成一行或倒序读取。
    by_direction = {}
    for char in page.chars:
        x, y = (char["x0"] + char["x1"]) / 2, (char["top"] + char["bottom"]) / 2
        if any(left <= x < right and top <= y < bottom for left, top, right, bottom in bounds):
            continue
        a, b = char["matrix"][:2]
        direction = ("ltr" if a >= 0 else "rtl") if char["upright"] else ("btt" if b > 0 else "ttb")
        by_direction.setdefault(direction, []).append(char)
    lines = []
    for direction, chars in by_direction.items():
        key = "char_dir" if direction in ("ltr", "rtl") else "char_dir_rotated"
        text = chars_to_textmap(chars, layout_bbox=page.bbox, **{key: direction})
        lines.extend(text.extract_text_lines(return_chars=False))
    lines.sort(key=lambda line: (line["top"], line["x0"]))
    return [{"cells": [line["text"]], "location": {"page": page.page_number, "line": i,
             "bbox": [line["x0"], line["top"], line["x1"], line["bottom"]], "unit": "pt"}}
            for i, line in enumerate(lines, 1)]


def extract(data):
    tables, pages = [], []
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        for page in pdf.pages:
            found = page.find_tables()
            bounds = [table.bbox for table in found]
            pages.append({"page": page.page_number, "metadata": margin_rows(page, bounds),
                          "unreadable": bool(not page.chars and page.images)})
            for table in found:
                tables.append({"page": page.page_number, "rows": source_rows(table)})
            page.close()
    return {"tables": tables, "pages": pages}


if __name__ == "__main__":
    sys.stdout.buffer.write(json.dumps(extract(sys.stdin.buffer.read()), ensure_ascii=False).encode("utf-8"))
