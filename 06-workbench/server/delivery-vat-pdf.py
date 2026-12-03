"""读取本机文字 PDF 的原表、合并区域与同页申报抬头。页码和表内行号从 1 起。"""
from bisect import bisect_left
from calendar import monthrange
import io
import json
import re
import sys
import unicodedata

import pdfplumber


def scope(lines):
    lines = [re.sub(r"\s+", "", unicodedata.normalize("NFKC", line)) for line in lines]
    text = "\n".join(lines)
    # 名称可能自带空格，只有行尾或原表上的下一项抬头是边界。
    next_label = (r"(?:纳税人名称(?:\(公章\))?|纳税人识别号(?:\(统一社会信用代码\))?|"
                  r"税款所属(?:时间|期)|所属行业|法定代表人(?:姓名)?|注册(?:地址|类型)|"
                  r"生产经营地址|电话号码|联系电话|填表日期|受理日期)\s*:")
    def printed(label, multiline=False):
        pattern = re.compile(label + r"\s*:\s*(.*?)\s*(?=" + next_label + r"|$)")
        values = []
        for i, line in enumerate(lines):
            for value in pattern.findall(line):
                if multiline:
                    for following in lines[i + 1:]:
                        if not re.fullmatch(r"[\w()·.-]+", following) or re.search(
                                r"项目|栏次|行次|本月|累计|税款所属|识别号|填表|申报表", following):
                            break
                        value += following
                values.append(value)
        return values

    names = printed(r"纳税人名称(?:\s*\(公章\))?", multiline=True)
    ids = printed(r"纳税人识别号(?:\s*\(统一社会信用代码\))?")
    spans = re.findall(r"税款所属(?:时间|期):自?(\d{4})年(\d+)月(\d+)日至(\d{4})年(\d+)月(\d+)日", "".join(lines))
    periods = set()
    for y1, m1, d1, y2, m2, d2 in spans:
        y, m = int(y1), int(m1)
        if not 1 <= m <= 12 or (y, m, 1, monthrange(y, m)[1]) != (int(y2), int(m2), int(d1), int(d2)):
            periods.add("")
        else:
            periods.add(f"{y:04d}-{m:02d}")
    def unique(values):
        return next(iter(set(values))) if len(set(values)) == 1 else ""

    return {
        "generalForm": "一般纳税人适用" in text and "增值税" in text and "小规模纳税人适用" not in text,
        "taxpayerName": unique(names), "period": unique(periods), "taxpayerId": unique(ids),
        "taxIdPrinted": "纳税人识别号" in text,
        "unitConflict": bool(re.search(r"(?:金额单位|计量单位|币种)\s*[:为]?\s*(?:人民币)?"
                                       r"(?:万[元圆]|千元|百元|角|分|美元|港币|欧元|USD|HKD|EUR)", text, re.I)),
        "conflict": len(set(names)) > 1 or len(periods) > 1 or len(set(ids)) > 1
                    or any(value and not re.fullmatch("[A-Za-z0-9]+", value) for value in ids),
    }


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


def extract(data):
    tables, incomplete = [], False
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        for page in pdf.pages:
            found = page.find_tables()
            # 同页出现不同主体或期间，不能从其中之一替另一张表填上抬头。
            header = scope((page.extract_text() or "").splitlines())
            if (not page.chars and page.images) or (header["generalForm"] and not found):
                incomplete = True
            for table in found:
                tables.append({"rows": source_rows(table), "scope": header})
            page.close()
    return {"tables": tables, "incomplete": incomplete}


if __name__ == "__main__":
    sys.stdout.buffer.write(json.dumps(extract(sys.stdin.buffer.read()), ensure_ascii=False).encode("utf-8"))
