// 随本机冷包交付固定的 BIFF 读取程序，原始工作簿通过标准输入传递。
export const xlsReaderSource = String.raw`
"""本机读取传统 BIFF 银行工作簿。标准输入传入原件字节，输出仅交回发起的本机进程。"""
import io
import json
import math
import struct
import sys

try:
    import xlrd
    from xlrd.biffh import XL_EOF, XL_FORMULA_OPCODES, bofcodes
except ImportError:
    sys.exit(3)


class LimitExceeded(Exception):
    pass


def formula_cells(book, sheet):
    # xlrd 对公式公开的是缓存值。只扫描各记录的类型和坐标，将公式交给预检提示复核。
    pos = sheet._position
    depth = 1
    result = set()
    while depth:
        opcode, length = struct.unpack_from("<HH", book.mem, pos)
        pos += 4
        if pos + length > len(book.mem):
            raise ValueError()
        if opcode in bofcodes:
            depth += 1
        elif opcode == XL_EOF:
            depth -= 1
        elif depth == 1 and opcode in XL_FORMULA_OPCODES:
            if length < 4:
                raise ValueError()
            result.add(struct.unpack_from("<HH", book.mem, pos))
        pos += length
    return result


def read_sheet(book, sheet):
    if sheet.nrows > 10000 or sheet.ncols > 256:
        raise LimitExceeded()
    formulas = formula_cells(book, sheet)
    rows = []
    for row_index in range(sheet.nrows):
        values, numeric, invalid, formats = [], [], [], {}
        for col in range(sheet.row_len(row_index)):
            cell = sheet.cell(row_index, col)
            value = ""
            if (row_index, col) in formulas:
                invalid.append([col, "statement_excel_formula"])
            elif cell.ctype == xlrd.XL_CELL_TEXT:
                value = cell.value
                if len(value) > 4096:
                    raise LimitExceeded()
            elif cell.ctype in (xlrd.XL_CELL_NUMBER, xlrd.XL_CELL_DATE):
                if not math.isfinite(cell.value):
                    raise ValueError()
                # 保留浮点值最短的可往返十进制表示；金额精度交给原有的银行分位规则校验。
                value = str(int(cell.value)) if cell.value == int(cell.value) else repr(cell.value)
                numeric.append(col)
                format_key = book.xf_list[cell.xf_index].format_key
                entry = book.format_map.get(format_key)
                formats[col] = entry.format_str if entry and entry.format_str else format_key
            elif cell.ctype not in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
                invalid.append([col, "statement_excel_cell_unsupported"])
            values.append(value)
        if any(values) or invalid:
            rows.append({"number": row_index + 1, "cells": values, "numericColumns": numeric,
                         "formats": formats, "invalidCells": invalid})
    return {"name": sheet.name, "date1904": bool(book.datemode), "rows": rows}


def main():
    request = json.loads(sys.stdin.buffer.readline(512))
    contents = sys.stdin.buffer.read(5 * 1024 * 1024 + 1)
    if len(contents) > 5 * 1024 * 1024:
        raise LimitExceeded()
    selected = request.get("sheet")
    with xlrd.open_workbook(file_contents=contents, logfile=io.StringIO(), formatting_info=True,
                            on_demand=True, ragged_rows=True) as book:
        if book.biff_version not in (50, 70, 80):
            raise ValueError()
        if book.nsheets > 64:
            raise LimitExceeded()
        result = []
        for index, name in enumerate(book.sheet_names()):
            if selected is not None and selected != name:
                continue
            sheet = book.sheet_by_index(index)
            if sheet.visibility == 0:
                result.append(read_sheet(book, sheet))
            book.unload_sheet(index)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


if __name__ == "__main__":
    try:
        main()
    except LimitExceeded:
        sys.exit(4)
    except Exception:
        # 不将可能带单元格内容的底层异常和诊断写入日志。
        sys.exit(2)
`;
