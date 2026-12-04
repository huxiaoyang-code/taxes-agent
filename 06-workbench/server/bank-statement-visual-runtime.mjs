// 随 ESM 冷拷贝的本机读取器。脚本参数与原件字节分开传递。
export const windowsOcr = String.raw`# 本机 Windows OCR。返回词框；原图只从标准输入进入该进程。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
} | Select-Object -First 1
function Wait-For($operation, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.Wait()
    return $task.Result
}
$languages = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$chinese = $languages | Where-Object { $_.LanguageTag -like 'zh-Hans*' -or $_.LanguageTag -eq 'zh-CN' } | Select-Object -First 1
$engine = if ($chinese) { [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($chinese) }
          else { [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (!$engine) { exit 2 }
$stream = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($stream)
$stream.Position = 0
$random = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($stream)
$decoder = Wait-For ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($random)) ([Windows.Graphics.Imaging.BitmapDecoder])
$pixels = Wait-For ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Wait-For ($engine.RecognizeAsync($pixels)) ([Windows.Media.Ocr.OcrResult])
$words = @(foreach ($line in $result.Lines) {
    foreach ($word in $line.Words) {
        $b = $word.BoundingRect
        [PSCustomObject]@{ text=$word.Text; x0=$b.X; top=$b.Y; x1=($b.X+$b.Width); bottom=($b.Y+$b.Height) }
    }
})
[Console]::WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject @{ words=$words; angle=$result.TextAngle }))
$pixels.Dispose()
$random.Dispose()
$stream.Dispose()
`;

export const pythonReader = String.raw`"""在本机按原页坐标读出表格。列的业务含义和金额校验交给银行导入层。"""

import csv
import io
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path


class ReadError(Exception):
    pass


MAX_PAGES = 60
MAX_WORDS = 60000
MAX_PIXELS = 32_000_000
DATE_HEADERS = {"日期", "交易日", "交易日期", "交易时间", "记账日期", "记账时间", "入账日期", "发生日期",
                "date", "transactiondate", "transactiontime", "bookingdate", "postingdate"}
REF_HEADERS = {"流水号", "交易流水号", "银行流水号", "交易序号", "交易参考号",
               "ref", "refid", "reference", "referencenumber", "transactionid"}


def normalized(text):
    return "".join(unicodedata.normalize("NFKC", text).lower().split())


def bounds(words):
    return [min(w["x0"] for w in words), min(w["top"] for w in words),
            max(w["x1"] for w in words), max(w["bottom"] for w in words)]


def at(page, line, box, unit, ocr):
    return {"page": page, "line": line, "bbox": [round(n, 2) for n in box],
            "unit": unit, "ocr": ocr}


def visual_lines(words):
    lines = []
    for w in sorted(words, key=lambda v: (v["top"], v["x0"])):
        if not w["text"].strip():
            continue
        height = w["bottom"] - w["top"]
        overlap = min(bottom, w["bottom"]) - max(top, w["top"]) if lines else 0
        if lines and overlap >= max(0.1, 0.4 * min(height, bottom - top)):
            lines[-1].append(w)
            top, bottom = min(top, w["top"]), max(bottom, w["bottom"])
        else:
            lines.append([w])
            top, bottom = w["top"], w["bottom"]
    return [sorted(line, key=lambda w: w["x0"]) for line in lines]


def cell_groups(line):
    groups = []
    height = statistics.median(w["bottom"] - w["top"] for w in line)
    for word in line:
        if not groups or word["x0"] - groups[-1][-1]["x1"] > max(1, height * 0.68):
            groups.append([])
        groups[-1].append(word)
    return groups


def cell_text(words):
    text = words[0]["text"]
    for previous, word in zip(words, words[1:]):
        gap = word["x0"] - previous["x1"]
        height = max(previous["bottom"] - previous["top"], word["bottom"] - word["top"])
        adjacent_chinese = "\u3400" <= text[-1] <= "\u9fff" and "\u3400" <= word["text"][0] <= "\u9fff"
        text += ("" if gap < height * 0.17 or adjacent_chinese else " ") + word["text"]
    return text.strip()


def ocr_cell(value):
    # 仅统一全半角和已识别标点附近的排版空格。字母、数字、金额符号一律不替换。
    value = unicodedata.normalize("NFKC", value)
    if re.fullmatch(r"[0-9+\-.,/年月日: ]+", value):
        return re.sub(r"\s*([.,/年月日:\-])\s*", r"\1", value)
    return value


def header_layout(groups, rules):
    boxes = [bounds(g) for g in groups]
    cuts, ruled = [], []
    for left, right in zip(boxes, boxes[1:]):
        in_gap = [x for x, y0, y1 in rules if left[2] < x < right[0]
                  and y0 <= left[3] and y1 >= left[3] + (left[3] - left[1])]
        cuts.append(in_gap[0] if len(in_gap) == 1 else (left[2] + right[0]) / 2)
        ruled.append(len(in_gap) == 1)
    return {"boxes": boxes, "cuts": cuts, "ruled": ruled, "cells": [cell_text(g) for g in groups]}


def assign_cells(groups, layout):
    cols = [[] for _ in layout["boxes"]]
    uncertain = False
    for group in groups:
        left, top, right, bottom = bounds(group)
        col = sum(cut <= (left + right) / 2 for cut in layout["cuts"])
        hleft, _, hright, _ = layout["boxes"][col]
        height = max(1, bottom - top)
        # 无格线时，金额处在两个标题之间且与任何标题均不对齐，必须回原件确认列归属。
        edges = ([col - 1] if col else []) + ([col] if col < len(cols) - 1 else [])
        if edges and not all(layout["ruled"][i] for i in edges):
            aligned = min(abs(hleft - left), abs(hright - right),
                          abs(hleft + hright - left - right) / 2) <= .68 * height
            overlap = min(hright, right) - max(hleft, left)
            if not aligned and overlap < .55 * min(right - left, hright - hleft):
                uncertain = True
        if any(left + 0.35 * height < cut < right - 0.35 * height for cut in layout["cuts"]):
            uncertain = True
        cols[col].extend(group)
    return [cell_text(col) if col else "" for col in cols], uncertain


def text_only(cells):
    return len(cells) == 1 and any(c.isalpha() for c in cells[0]) and not any(c.isnumeric() for c in cells[0])


def table_page(words, page_no, unit, ocr, hints, rules, previous, size):
    rows, issues = [], []
    layout = None
    date_headers = DATE_HEADERS | {normalized(str((hints.get("columns") or {}).get("date", "")))}
    requested = hints.get("headerRow")
    previous = previous if previous and previous["size"] == size and previous["unit"] == unit else None
    last_dated, paragraphs = 0, []
    for line_no, line in enumerate(visual_lines(words), 1):
        groups = cell_groups(line)
        raw_cells = [cell_text(g) for g in groups]
        loc = at(page_no, line_no, bounds(line), unit, ocr)
        is_header = len(groups) >= 2 and (any(normalized(c) in date_headers for c in raw_cells)
                                         or requested == line_no)
        if is_header:
            layout = header_layout(groups, rules)
            layout.update(size=size, unit=unit, location=loc)
            cells = raw_cells
        else:
            # 无重复表头的续页沿用同尺寸上页坐标，本页的每一条非空行均保留。
            if not layout and previous and any(re.search(r"[0-9]{4}\s*[-/.年]", c) for c in raw_cells):
                layout = previous
                rows.append({"cells": layout["cells"], "location": layout["location"], "carriedHeader": True})
            if layout:
                cells, uncertain = assign_cells(groups, layout)
                if text_only(raw_cells) and line[0]["x0"] < layout["cuts"][0]:
                    paragraphs.append((len(rows), raw_cells, uncertain))
                elif uncertain:
                    issues.append({"code": "bank_statement_column_unclear", "location": loc})
            else:
                cells = raw_cells
        cells = [ocr_cell(c) for c in cells] if ocr else cells
        rows.append({"cells": cells, "location": loc})
        # 原图往往把日期拆成 2026 / 01 / 08；在实际日期栏归组后判定末笔，页码和账号不参与。
        if layout and any(normalized(label) in date_headers and re.match(r"^\d{4}(?:[-/.年]\d|\d{4}$)", cells[i])
                          for i, label in enumerate(layout["cells"])):
            last_dated = line_no
        if any(w.get("confidence", 100) < 45 for w in line):
            issues.append({"code": "bank_statement_ocr_uncertain", "location": loc})
    for index, raw_cells, uncertain in paragraphs:
        row = rows[index]
        if 0 < last_dated < row["location"]["line"]:
            row["cells"] = [ocr_cell(c) for c in raw_cells] if ocr else raw_cells
        elif uncertain:
            issues.append({"code": "bank_statement_column_unclear", "location": row["location"]})
    if not layout:
        loc = rows[0]["location"] if rows else at(page_no, 1, [0, 0, *size], unit, ocr)
        issues.append({"code": "bank_statement_table_header_unclear", "location": loc})
    return {"page": page_no, "rows": rows}, issues, layout

def tesseract_words(png):
    binary = shutil.which("tesseract")
    if not binary:
        raise ReadError("bank_statement_ocr_unavailable")
    langs = subprocess.run([binary, "--list-langs"], capture_output=True, timeout=10)
    languages = set(langs.stdout.decode(errors="replace").splitlines())
    selected = [lang for lang in ("chi_sim", "eng") if lang in languages]
    if not selected:
        raise ReadError("bank_statement_ocr_unavailable")
    proc = subprocess.run([binary, "stdin", "stdout", "-l", "+".join(selected), "--psm", "6", "tsv"],
                          input=png, capture_output=True, timeout=30)
    if proc.returncode:
        raise ReadError("bank_statement_ocr_unavailable")
    words = []
    for row in csv.DictReader(io.StringIO(proc.stdout.decode("utf-8")), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] == "5" and row.get("text", "").strip():
            x, y = int(row["left"]), int(row["top"])
            words.append({"text": row["text"], "x0": x, "top": y, "x1": x + int(row["width"]),
                          "bottom": y + int(row["height"]), "confidence": float(row["conf"])})
    return words, 0


def ocr_words(image):
    if image.width * image.height > MAX_PIXELS:
        raise ReadError("bank_statement_document_too_complex")
    from PIL import Image
    scale = min(1.0, 3600 / max(image.size))
    small = (image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))),
                          Image.Resampling.LANCZOS) if scale < 1 else image)
    png = io.BytesIO()
    small.save(png, format="PNG")
    if os.name == "nt":
        exe = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        proc = subprocess.run([str(exe), "-NoProfile", "-NonInteractive", "-File", str(ocr_script)],
                              input=png.getvalue(), capture_output=True, timeout=35,
                              creationflags=subprocess.CREATE_NO_WINDOW)
        if proc.returncode:
            raise ReadError("bank_statement_ocr_unavailable")
        result = json.loads(proc.stdout.decode("utf-8-sig"))
        words, angle = result["words"], result["angle"] or 0
    else:
        words, angle = tesseract_words(png.getvalue())
    for w in words:
        for key in ("x0", "top", "x1", "bottom"):
            w[key] /= scale
    return words, angle


def clear_rules(mask, fraction):
    # 去掉长横线；转置后同样处理竖线。余下笔画用于发现 OCR 完全漏掉的内容。
    from PIL import ImageDraw
    draw = ImageDraw.Draw(mask)
    pattern = re.compile(b"\xff{%d,}" % max(12, int(mask.width * fraction)))
    data = mask.tobytes()
    for y in range(mask.height):
        start = y * mask.width
        for match in pattern.finditer(data, start, start + mask.width):
            draw.line((match.start() - start, y, match.end() - start - 1, y), fill=0)
    return mask


def unread_marks(image, words, table, start_y):
    from PIL import Image, ImageDraw
    # 用原图暗色笔画核对识别覆盖，整行或单元格漏识别也要报告其原件位置。
    scale = min(1, 1100 / max(image.size))
    grey = image.convert("L").resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))))
    mask = grey.point(lambda v: 255 if v < 145 else 0)
    draw = ImageDraw.Draw(mask)
    draw.rectangle([0, 0, mask.width, max(0, int(start_y * scale) - 1)], fill=0)
    for w in words:
        pad = max(1, (w["bottom"] - w["top"]) * 0.10)
        draw.rectangle(((w["x0"] - pad) * scale, (w["top"] - pad) * scale,
                        (w["x1"] + pad) * scale, (w["bottom"] + pad) * scale), fill=0)
    mask = clear_rules(clear_rules(mask, .20).transpose(Image.Transpose.TRANSPOSE), .15).transpose(Image.Transpose.TRANSPOSE)
    median_h = max(5, statistics.median(w["bottom"] - w["top"] for w in words) * scale)
    issues = []
    for band in re.finditer(b"\x01+", bytes(mask.getprojection()[1])):
        y0, y1 = band.span()
        if y1 - y0 < median_h * .22:
            continue
        stripe = mask.crop((0, y0, mask.width, y1))
        rect = stripe.getbbox()
        if rect and rect[2] - rect[0] >= median_h * .30 and stripe.histogram()[255] >= median_h * median_h * .08:
            box = [rect[0] / scale, y0 / scale, rect[2] / scale, y1 / scale]
            nearest = min(table["rows"], key=lambda r: abs(r["location"]["bbox"][1] - box[1]))
            issues.append({"code": "bank_statement_ocr_unread",
                           "location": at(table["page"], nearest["location"]["line"], box, "px", True)})
    return issues


def scale_words(words, sx, sy):
    for w in words:
        w["x0"] *= sx
        w["x1"] *= sx
        w["top"] *= sy
        w["bottom"] *= sy


def differing_rows(first, second):
    # 两次识别都要读回相同的表头、交易及说明。单段文字仅允许大小写和排版空白差别。
    def content(row):
        cells = row["cells"]
        return [" ".join(c.split()).casefold() for c in cells] if not any(c.isnumeric() for v in cells for c in v) else cells
    a, b = first, second
    i = j = 0
    while i < len(a) and j < len(b):
        left, right = a[i]["location"], b[j]["location"]
        y = left["bbox"][1]
        dy = right["bbox"][1] - y
        if abs(dy) <= .5 * max(1, left["bbox"][3] - y):
            if content(a[i]) != content(b[j]):
                yield left
            i += 1
            j += 1
        elif dy > 0:
            yield left
            i += 1
        else:
            yield right
            j += 1
    for row in a[i:] + b[j:]:
        yield row["location"]


def read_image(image, page_no, hints, previous, size, unit):
    from PIL import ImageFilter
    sx, sy = size[0] / image.width, size[1] / image.height
    def recognition(picture):
        pixels, angle = ocr_words(picture)
        if len(pixels) > MAX_WORDS:
            raise ReadError("bank_statement_document_too_complex")
        words = [dict(w) for w in pixels]
        scale_words(words, sx, sy)
        return (*table_page(words, page_no, unit, True, hints, [], previous, size), pixels, angle)

    table, issues, layout, pixel_words, angle = recognition(image)
    if layout and pixel_words:
        # 在原分辨率下将原图与增强笔画的图分别识别，避免缩小图像时丢掉小数点。
        other, second_issues, _, _, _ = recognition(image.filter(ImageFilter.SHARPEN))
        issues.extend(second_issues)
        for loc in differing_rows(table["rows"], other["rows"]):
            issues.append({"code": "bank_statement_ocr_disagreement", "location": loc})
        refs = REF_HEADERS | {normalized(str((hints.get("columns") or {}).get("refId", "")))}
        dates = DATE_HEADERS | {normalized(str((hints.get("columns") or {}).get("date", "")))}
        ref_cols = [i for i, cell in enumerate(layout["cells"]) if normalized(cell) in refs]
        date_cols = [i for i, cell in enumerate(layout["cells"]) if normalized(cell) in dates]
        for row in table["rows"]:
            cells = row["cells"]
            if any(i < len(cells) and re.search(r"(?:[IOl]\s*\d|\d\s*[IOl])", cells[i]) for i in ref_cols):
                issues.append({"code": "bank_statement_ocr_reference_unclear", "location": row["location"]})
            if any(i < len(cells) and re.match(r"\d{4}", cells[i]) and
                   re.search(r"[^\d\s年月日.T:/-]", cells[i]) for i in date_cols):
                issues.append({"code": "bank_statement_ocr_date_unclear", "location": row["location"]})
        start_y = layout["location"]["bbox"][1] / sy if layout["location"]["page"] == page_no else 0
        for issue in unread_marks(image, pixel_words, table, start_y):
            loc = issue["location"]
            box = [v * f for v, f in zip(loc["bbox"], [sx, sy, sx, sy])]
            nearest = min(table["rows"], key=lambda r: abs(r["location"]["bbox"][1] - box[1]))
            issue["location"] = at(page_no, nearest["location"]["line"], box, unit, True)
            issues.append(issue)
    if abs(angle) > 3:
        issues.append({"code": "bank_statement_image_skewed", "location": at(page_no, 1, [0, 0, *size], unit, True)})
    return table, issues, layout



# 页边图里印着的声明和文字表格中的声明具有相同效力。这里核对是否完整读出标签与值，
# 币种、计量单位是否支持以及本方账号是否匹配均交给同一业务校验。
MARGIN_LABEL = re.compile(
    r"(?:本方|本户|己方|本单位)?(?:开户)?(?:银行|结算)?(?:账号|帐号|账户号(?:码)?)|"
    r"银行卡号|(?:bank\s+)?account\s*(?:number|no\.?|#)|"
    r"金额单位|货币单位|计量单位|单位|(?:交易)?(?:币种|币别|货币)(?:代码)?|"
    r"currency(?:\s+code)?|ccy|(?:amount\s+)?units?", re.I)


def declaration_values(cells, compare=False):
    line = unicodedata.normalize("NFKC", " ".join(cells)).strip()
    line = re.sub(r"(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])", "", line)
    if compare:
        # 词框偶尔把 Account 切成 Accou 与 nt。仅在比对标签时忽略这些断词，原字和业务值均不改写。
        line = re.sub(r"\ba\s*c\s*c\s*o\s*u\s*n\s*t(?=\s*(?:no|number|#))", "Account", line, flags=re.I)
    labels = list(MARGIN_LABEL.finditer(line))
    if not labels or line[:labels[0].start()].strip():
        return None
    values = []
    for i, label in enumerate(labels):
        stop = labels[i+1].start() if i+1 < len(labels) else len(line)
        value = line[label.end():stop].strip(" \t;；|、/").lstrip(" :=.·" if compare else " :=")
        if not value:
            return None
        if re.search(r"账号|帐号|账户号|卡号|account", label.group(), re.I):
            if not re.fullmatch(r"\d(?:[\d -]*\d)?", value):
                return None
        elif not re.fullmatch(r"[A-Za-z\u3400-\u9fff¥￥$€£][A-Za-z\u3400-\u9fff¥￥$€£ '\-]{0,35}", value):
            return None
        values.append((normalized(label.group()).rstrip("."), value))
    return values


def plain_stripe(image):
    # 只认纯色或至多两道颜色分界的装饰线。多条竖纹可能是条码，仍需核实。
    from PIL import Image, ImageChops
    for line in [image.crop((0, 0, 1, image.height)), image.crop((0, 0, image.width, 1))]:
        colors = list(line.getdata())
        if sum(a != b for a, b in zip(colors, colors[1:])) <= 2 and not ImageChops.difference(
                image, line.resize(image.size, Image.Resampling.NEAREST)).getbbox():
            return True
    return False


def margin_content(image):
    from PIL import Image, ImageDraw, ImageFilter, ImageChops
    if plain_stripe(image):
        return [], []
    def read_lines(picture):
        words, angle = ocr_words(picture)
        if len(words) > MAX_WORDS:
            raise ReadError("bank_statement_document_too_complex")
        scale_words(words, image.width/picture.width, image.height/picture.height)
        result = [([ocr_cell(cell_text(g)) for g in cell_groups(line)], bounds(line))
                  for line in visual_lines(words)]
        return result, words, angle

    def evidence(cells, compare=False):
        return declaration_values(cells, compare) or (("text", " ".join(cells[0].split()).casefold()) if text_only(cells) else None)

    all_pixels = [0, 0, *image.size]
    try:
        rows, words, angle = read_lines(image)
        other, _, angle2 = read_lines(image.filter(ImageFilter.SHARPEN))
        comparison = [[evidence(cells, True) for cells, _ in variant] for variant in (rows, other)]
        if rows and (any(not evidence(cells) for cells, _ in rows) or comparison[0] != comparison[1]):
            # 调整抽样后须仍读出完全相同的每个业务值，只采纳真实识别且标签完整的版本。
            scaled = image.resize((max(1, round(image.width*.9)), max(1, round(image.height*.9))), Image.Resampling.LANCZOS)
            third, word3, angle3 = read_lines(scaled)
            comparison.append([evidence(cells, True) for cells, _ in third])
            if all(comparison[0] == c for c in comparison) and all(evidence(cells) for cells, _ in third):
                rows, words, angle = third, word3, max(abs(angle), abs(angle3))
    except (ReadError, subprocess.TimeoutExpired):
        return [], [("bank_statement_image_metadata_unread", all_pixels)]
    if not rows or abs(angle) > 3 or abs(angle2) > 3:
        return rows, [("bank_statement_image_metadata_unread", all_pixels)]
    problems = []
    if not all(comparison[0] == c for c in comparison):
        problems.append(("bank_statement_image_metadata_uncertain", all_pixels))
    for cells, box in rows:
        if not evidence(cells):
            problems.append(("bank_statement_image_metadata_unclear", box))
    if any(w.get("confidence", 100) < 45 for w in words):
        problems.append(("bank_statement_image_metadata_uncertain", all_pixels))

    # 已识别一行不能掩盖另一行未读到的淡色印字。保留所有未被词框解释的色差位置。
    remaining = image.copy()
    background = image.getpixel((0, 0))
    draw = ImageDraw.Draw(remaining)
    for w in words:
        h = w["bottom"] - w["top"]
        padx, pady = max(1, .10*h), max(1, .36*h)
        draw.rectangle((w["x0"]-padx, w["top"]-pady, w["x1"]+padx, w["bottom"]+pady), fill=background)
    if not plain_stripe(remaining):
        diff = ImageChops.difference(remaining, Image.new(image.mode, image.size, background))
        box = diff.getbbox()
        if box:
            problems.append(("bank_statement_image_metadata_unread", list(box)))
    return rows, problems


def transaction_band(table, page_no):
    here = [r for r in table["rows"] if r["location"]["page"] == page_no]
    dated = [r for r in here if any(re.match(r"^\d{4}(?:[-/.年]\d|\d{4})", str(c)) for c in r["cells"])]
    if not dated:
        return None
    header = [r for r in here if any(normalized(c) in DATE_HEADERS for c in r["cells"])]
    boxes = [r["location"]["bbox"] for r in header + dated]
    return min(b[1] for b in boxes), max(b[3] for b in boxes), min(b[0] for b in boxes), max(b[2] for b in boxes)


def margin_evidence(page_view, page_no, band, images, native_words, cache):
    import hashlib
    view = page_view.original.convert("RGB")
    x0, y0, x1, y1 = page_view.bbox
    sx, sy = view.width / (x1-x0), view.height / (y1-y0)
    metadata, notes, issues = [], [], []
    left_pics = [p for p in images if p["x1"] <= band[2]]
    right_pics = [p for p in images if p["x0"] >= band[3]]
    middle = [p for p in images if p["x1"] > band[2] and p["x0"] < band[3]]
    regions = [(x0,y0,x1,band[0],middle), (x0,band[1],x1,y1,middle),
               (x0,y0,band[2],y1,left_pics), (band[3],y0,x1,y1,right_pics)]
    for start, lo, end, hi, pictures in regions:
        rects = []
        for pic in pictures:
            rect = (max(start, pic["x0"]), max(lo, pic["top"]), min(end, pic["x1"]), min(hi, pic["bottom"]))
            if rect[2] <= rect[0] or rect[3] <= rect[1]:
                continue
            rects.append(rect)
            native = pic.get("srcsize")
            if native and (native[0] > pic["width"]*sx+1 or native[1] > pic["height"]*sy+1):
                # 页面尺寸上限迫使缩采样时，即使渲染后成为纯色，原来的细字也不能算装饰。
                issues.append({"code": "bank_statement_image_metadata_unread", "location": at(page_no, 1, rect, "pt", True)})
        if not rects:
            continue
        # 同一栏的标签和值可能分印在相邻图片或文字层。按可见的整行合读。
        top, bottom = min(r[1] for r in rects), max(r[3] for r in rects)
        rects += [bounds([w]) for w in native_words if w["bottom"] > top and w["top"] < bottom
                  and w["top"] >= lo and w["bottom"] <= hi and w["x0"] >= start and w["x1"] <= end]
        left = max(0, math.floor((min(r[0] for r in rects)-x0)*sx))
        up = max(0, math.floor((min(r[1] for r in rects)-y0)*sy))
        right = min(view.width, math.ceil((max(r[2] for r in rects)-x0)*sx))
        down = min(view.height, math.ceil((max(r[3] for r in rects)-y0)*sy))
        if right <= left or down <= up:
            continue
        picture = view.crop((left, up, right, down))
        key = (picture.size, hashlib.sha256(picture.tobytes()).digest())
        if key not in cache:
            cache[key] = margin_content(picture)
        rows, problems = cache[key]

        def location(box):
            return at(page_no, 1, [x0+(left+box[0])/sx, y0+(up+box[1])/sy,
                                   x0+(left+box[2])/sx, y0+(up+box[3])/sy], "pt", True)
        for cells, box in rows:
            row = {"cells": cells, "location": location(box)}
            if not declaration_values(cells) and text_only(cells):
                if row["location"]["bbox"][1] >= band[1]:
                    notes.append(row)
                else:
                    issues.append({"code": "bank_statement_image_metadata_unclear", "location": row["location"]})
            else:
                metadata.append(row)
        issues.extend({"code": code, "location": location(box)} for code, box in problems)
    return metadata, notes, issues


def number_metadata(table, issues):
    # 各页独立编号，重复的 XObject 只复用像素识别结果，绝不复用页码或原件坐标。
    page = table["page"]
    native = [r for r in table["rows"] if r["location"]["page"] == page]
    meta = table["metadata"]
    ordered = sorted(native + meta, key=lambda r: r["location"]["bbox"][1])
    positions = []
    for row in ordered:
        loc = row["location"]
        box = loc["bbox"]
        if not positions or box[1] >= positions[-1][1]:
            positions.append((box[1], box[3]))
        loc["line"] = len(positions)
    for item in issues:
        loc = item["location"]
        if loc["page"] == page and positions:
            loc["line"] = min(range(len(positions)), key=lambda i: abs(positions[i][0] - loc["bbox"][1])) + 1


def read(raw, extension, hints):
    from PIL import Image, ImageOps
    tables, issues = [], []
    if extension != ".pdf":
        with Image.open(io.BytesIO(raw)) as file:
            expected = "PNG" if extension == ".png" else "JPEG"
            if file.format != expected or getattr(file, "n_frames", 1) != 1:
                raise ReadError("bank_statement_document_invalid")
            if file.width * file.height > MAX_PIXELS:
                raise ReadError("bank_statement_document_too_complex")
            image = ImageOps.exif_transpose(file).convert("RGBA")
            background = Image.new("RGB", image.size, "white")
            background.paste(image, mask=image.getchannel("A"))
            table, issues, _ = read_image(background, 1, hints, None, background.size, "px")
            return {"tables": [table], "issues": issues}
    import pdfplumber
    if not raw.startswith(b"%PDF-"):
        raise ReadError("bank_statement_document_invalid")
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        if not 1 <= len(pdf.pages) <= MAX_PAGES:
            raise ReadError("bank_statement_document_too_complex")
        previous = None
        margin_cache = {}
        for page in pdf.pages:
            size = (page.width, page.height)
            if not all(math.isfinite(n) and 0 < n < 6000 for n in size) or len(page.chars) > 400000:
                raise ReadError("bank_statement_document_too_complex")
            words = page.extract_words(x_tolerance=1.8, y_tolerance=2.5)
            if len(words) > MAX_WORDS:
                raise ReadError("bank_statement_document_too_complex")
            rules = [(edge["x0"], edge["top"], edge["bottom"]) for edge in page.edges if edge["orientation"] == "v"]
            table, found, layout = table_page(words, page.page_number, "pt", False, hints, rules, previous, size)
            band = transaction_band(table, page.page_number) if layout else None
            if page.images or not layout:
                # 扫描表体与数字文字表分开处理。页边图用其实际像素裁读，页眉的外币或错号也能阻断导入。
                embedded = [max(p["srcsize"][0]/p["width"], p["srcsize"][1]/p["height"]) for p in page.images
                            if min(p["width"],p["height"]) > 0 and p.get("srcsize")]
                zoom = min(max(1, max(embedded, default=3)), 3200 / max(size))
                page_view = page.to_image(resolution=72 * zoom, antialias=True, force_mediabox=True)
                body_images = [pic for pic in page.images if band and pic["bottom"] > band[0] and pic["top"] < band[1]
                               and pic["x1"] > band[2] and pic["x0"] < band[3]]
                if not band or body_images:
                    original = table
                    table, found, layout = read_image(page_view.original, page.page_number, hints, previous, size, "pt")
                    if band:
                        # 表内的局部图片不能让图片外的可靠文字行随 OCR 改写。图文互相覆盖又不一致时待核。
                        for row in original["rows"]:
                            loc = row["location"]
                            if loc["page"] != page.page_number or not any(re.match(r"^\d{4}(?:[-/.年]\d|\d{4})", c) for c in row["cells"]):
                                continue
                            left, top, right, bottom = loc["bbox"]
                            hits = [i for i, other in enumerate(table["rows"]) if other["location"]["page"] == loc["page"]
                                    and top < (other["location"]["bbox"][1]+other["location"]["bbox"][3])/2 < bottom]
                            covered = any(pic["top"] < bottom and pic["bottom"] > top
                                          and pic["x0"] < right and pic["x1"] > left for pic in body_images)
                            if covered and (len(hits) != 1 or table["rows"][hits[0]]["cells"] != row["cells"]):
                                found.append({"code": "bank_statement_pdf_layers_disagree", "location": loc})
                            if len(hits) == 1:
                                table["rows"][hits[0]] = row
                            elif not hits:
                                table["rows"].append(row)
                            else:
                                found.append({"code": "bank_statement_pdf_layers_disagree", "location": loc})
                        table["rows"].sort(key=lambda r: (r["location"]["page"], r["location"]["bbox"][1]))
                    band = transaction_band(table, page.page_number)
                if band and page.images:
                    metadata, notes, problems = margin_evidence(page_view, page.page_number, band, page.images, words, margin_cache)
                    if metadata or notes or problems:
                        # 一张扫描图中整页和页脚裁片可能同时读到说明；位置相同而原字不同必须待核。
                        for note in notes:
                            here = note["location"]
                            same = [r for r in table["rows"] if r["location"]["page"] == here["page"] and
                                    r["location"]["bbox"][1] < (here["bbox"][1]+here["bbox"][3])/2 < r["location"]["bbox"][3]]
                            if not same:
                                table["rows"].append(note)
                            elif not any(r["cells"] == note["cells"] for r in same):
                                problems.append({"code": "bank_statement_ocr_disagreement", "location": here})
                        table["rows"].sort(key=lambda r: (r["location"]["page"], r["location"]["bbox"][1]))
                        table["metadata"] = metadata
                        found.extend(problems)
                        number_metadata(table, found)
            tables.append(table)
            issues.extend(found)
            previous = layout
            page.close()
    return {"tables": tables, "issues": issues}


if __name__ == "__main__":
    try:
        options = json.loads(sys.stdin.buffer.readline(72 * 1024))
        # 冷包携带固定的读取器代码。临时目录只含受信 PS 源；原件与结果均留在管道内。
        if os.name == "nt":
            with tempfile.TemporaryDirectory(prefix="finance-bank-ocr-") as temp:
                ocr_script = Path(temp) / "bank-ocr.ps1"
                ocr_script.write_text(options.pop("windowsOcr"), encoding="utf-8-sig")
                output = read(sys.stdin.buffer.read(), sys.argv[1], options)
        else:
            output = read(sys.stdin.buffer.read(), sys.argv[1], options)
    except ReadError as exc:
        output = {"code": str(exc)}
    except (ImportError, FileNotFoundError):
        output = {"code": "bank_statement_reader_unavailable"}
    except subprocess.TimeoutExpired:
        output = {"code": "bank_statement_reader_timeout"}
    except Exception:
        # 第三方解析异常可能包含原文片段，只返回稳定错误码。
        output = {"code": "bank_statement_document_invalid"}
    json.dump(output, sys.stdout, ensure_ascii=True, allow_nan=False)
`;
