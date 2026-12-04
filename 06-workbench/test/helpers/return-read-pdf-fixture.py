"""生成有真实合并表头的合成申报 PDF，两个组的本月栏故意放在不同位置。"""
import io
import json
import sys

from reportlab.lib import colors
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas
from reportlab.platypus import Table, TableStyle


fixture = json.loads(sys.stdin.buffer.read())
output = io.BytesIO()
pdf = canvas.Canvas(output, pagesize=(820, 600))
pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
for page in fixture:
    pdf.setFont("STSong-Light", 13)
    if "cover" in page:
        pdf.drawString(24, 560, page["cover"])
        pdf.showPage()
        continue
    pdf.drawString(24, 560, "增值税及附加税费申报表（一般纳税人适用）")
    pdf.drawString(24, 535, "纳税人名称：" + page["name"])
    if page.get("nameContinuation"):
        pdf.drawString(24, 523, page["nameContinuation"])
    pdf.drawString(24, 508, "税款所属时间：自 2026 年 9 月 1 日 至 2026 年 9 月 30 日")
    pdf.drawString(24, 490, "纳税人识别号（统一社会信用代码）：" + page["id"])
    for x, y, angle, text in page.get("margin", []):
        pdf.saveState()
        pdf.translate(x, y)
        pdf.rotate(angle)
        pdf.drawString(0, 0, text)
        pdf.restoreState()
    rows = [[page.get("itemHeader", "项目"), "", page.get("lineHeader", "栏次"),
             page.get("refundGroup", "即征即退项目"), "", page.get("generalGroup", "一般项目"), ""],
            ["", "", "", "本月数", "本年累计", "本年累计", "本月数"], *page["rows"]]
    widths = [52, 170, 42, 75, 75, 75, 75]
    style = [
        ("FONT", (0, 0), (-1, -1), "STSong-Light", 10), ("GRID", (0, 0), (-1, -1), 0.7, colors.black),
        ("SPAN", (0, 0), (1, 1)), ("SPAN", (2, 0), (2, 1)),
        ("SPAN", (3, 0), (4, 0)), ("SPAN", (5, 0), (6, 0)),
    ]
    unit_columns = list(page.get("unitColumns", []))
    if "rowUnits" in page:
        unit_columns.insert(0, {"label": "金额计量单位", "values": page["rowUnits"], "span": page.get("unitSpan")})
    for unit_column in unit_columns:
        column = len(widths)
        widths.append(unit_column.get("width", 90))
        rows[0].append(unit_column["label"])
        rows[1].append("")
        for index, data in enumerate(rows[2:]):
            data.append(unit_column["values"][index])
        style.append(("SPAN", (column, 0), (column, 1)))
        if unit_column.get("span"):
            first, last = unit_column["span"]
            style.append(("SPAN", (column, first - 1), (column, last - 1)))
    original = Table(rows, colWidths=widths, rowHeights=23)
    original.setStyle(TableStyle(style))
    _, height = original.wrap(780, 450)
    original.drawOn(pdf, 24, 460 - height)
    pdf.showPage()
pdf.save()
sys.stdout.buffer.write(output.getvalue())
