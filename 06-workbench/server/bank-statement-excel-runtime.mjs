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


def unicode_field(data, offset, count):
    if offset + 3 > len(data) or struct.unpack_from("<H", data, offset)[0] != count:
        raise ValueError()
    wide = data[offset + 2]
    end = offset + 3 + count * (wide + 1)
    if wide not in (0, 1) or end > len(data):
        raise ValueError()
    return data[offset + 3:end].decode("utf-16le" if wide else "latin1"), end


def sheet_records(book, sheet):
    # xlrd 只公开公式缓存，且不公开打印文本。读取当前工作表的记录，跳过内嵌图表及自定义视图。
    pos = sheet._position
    depth = 1
    formulas, fields = set(), []
    custom_view = different_even = False
    while depth:
        opcode, length = struct.unpack_from("<HH", book.mem, pos)
        pos += 4
        if pos + length > len(book.mem):
            raise ValueError()
        if opcode in bofcodes:
            depth += 1
        elif opcode == XL_EOF:
            depth -= 1
        elif depth == 1 and opcode in (0x01AA, 0x01AB):
            custom_view = opcode == 0x01AA
        elif depth == 1 and opcode in XL_FORMULA_OPCODES:
            if length < 4:
                raise ValueError()
            formulas.add(struct.unpack_from("<HH", book.mem, pos))
        elif depth == 1 and not custom_view and length and opcode in (0x0014, 0x0015):
            data = book.mem[pos:pos + length]
            if book.biff_version == 80:
                count = struct.unpack_from("<H", data)[0]
                text = unicode_field(data, 0, count)[0] if count else ""
            else:
                if len(data) < 1 + data[0]:
                    raise ValueError()
                text = data[1:1 + data[0]].decode(book.encoding or "cp1252")
            fields.append({"section": "printHeader" if opcode == 0x0014 else "printFooter",
                           "variant": "all", "text": text})
        elif depth == 1 and not custom_view and opcode == 0x089C:
            data = book.mem[pos:pos + length]
            if len(data) < 38:
                raise ValueError()
            if data[12:28] == bytes(16):
                flags, *sizes = struct.unpack_from("<5H", data, 28)
                different_even = bool(flags & 1)
                offset = 38
                for index, size in enumerate(sizes):
                    if not size:
                        # 空版式有的写成空 XLUnicodeString，有的省略；下一段非空字符串的长度不会为零。
                        if data[offset:offset + 3] in (b"\0\0\0", b"\0\0\1"):
                            offset += 3
                        continue
                    text, offset = unicode_field(data, offset, size)
                    active = flags & (1 if index < 2 else 2)
                    if active:
                        fields.append({"section": "printFooter" if index % 2 else "printHeader",
                                       "variant": "even" if index < 2 else "first", "text": text})
        pos += length
    if different_even:
        for field in fields:
            if field["variant"] == "all":
                field["variant"] = "odd"
    return formulas, fields


def read_sheet(book, sheet):
    if sheet.nrows > 10000 or sheet.ncols > 256:
        raise LimitExceeded()
    formulas, print_fields = sheet_records(book, sheet)
    # xlrd 的终点不包含在区域内。统一成 Excel 实际行号、从零起算的列，两个终点均包含在内。
    merged_ranges = [[top + 1, bottom, left, right - 1] for top, bottom, left, right in sheet.merged_cells]
    rows = []
    for row_index in range(sheet.nrows):
        values, numeric, invalid, formats, blank_columns = [], [], [], {}, []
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
            elif cell.ctype == xlrd.XL_CELL_BLANK:
                border = book.xf_list[cell.xf_index].border
                if any((border.left_line_style, border.right_line_style, border.top_line_style, border.bottom_line_style)):
                    blank_columns.append(col)
            values.append(value)
        if any(values) or invalid:
            rows.append({"number": row_index + 1, "cells": values, "numericColumns": numeric,
                         "formats": formats, "invalidCells": invalid, "blankColumns": blank_columns})
    return {"name": sheet.name, "date1904": bool(book.datemode), "rows": rows,
            "printFields": print_fields, "mergedRanges": merged_ranges}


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
