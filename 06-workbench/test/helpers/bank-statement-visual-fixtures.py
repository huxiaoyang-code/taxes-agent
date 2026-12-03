"""生成同一份合成对账单的排版 PDF、本机照片与扫描件，用于正常入口核对。"""

import os
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
headers = ["交易日期", "收入", "支出", "流水号"]
records = [["2026-01-08", "93.27", "", "A1001"], ["2026-01-09", "", "57.31", "A1002"]]
font_dir = Path(os.environ.get("SystemRoot", "/")) / "Fonts"
chinese = next((p for p in [font_dir / "msyh.ttc", Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")]
                if p.exists()), None)
if not chinese:
    headers = ["Date", "Inflow", "Outflow", "Ref"]
head_font = ImageFont.truetype(str(chinese) if chinese else "DejaVuSans.ttf", 48)
digit_font = ImageFont.truetype(str(font_dir / "calibri.ttf") if (font_dir / "calibri.ttf").exists() else "DejaVuSans.ttf", 35)
image = Image.new("RGB", (1380, 350), "white")
pen = ImageDraw.Draw(image)
for i, row in enumerate([headers, *records]):
    for x, value in zip([48, 490, 780, 1050], row):
        pen.text((x, 30 + i * 105), value.replace("-", "/"), fill="black", font=head_font if i == 0 else digit_font)
image.save(root / "statement.png")
image.save(root / "statement.jpg", quality=92)

foreign = Image.new("RGB", (image.width, image.height + 95), "white")
foreign.paste(image, (0, 95))
ImageDraw.Draw(foreign).text((48, 8), "Currency USD", fill="black", font=head_font)
foreign.save(root / "currency-title.png")

# 首轮中文 OCR 实际出现日期横线/汉字一、流水号 1/I 分歧的原始排版，保留作反例。
ambiguous = Image.new("RGB", image.size, "white")
pen = ImageDraw.Draw(ambiguous)
old_font = ImageFont.truetype(str(font_dir / "arial.ttf") if (font_dir / "arial.ttf").exists() else "DejaVuSans.ttf", 48)
for i, row in enumerate([headers, *records]):
    for x, value in zip([48, 490, 780, 1050], row):
        pen.text((x, 30 + i * 105), value, fill="black", font=head_font if i == 0 else old_font)
ambiguous.save(root / "ambiguous-original.png")

# 漏小数点探测原行用 35 像素等线、原横坐标、黑字白底。只在上方补银行表头，保持字形原样。
deng = font_dir / "Deng.ttf"
risk_font = ImageFont.truetype(str(deng) if deng.exists() else "DejaVuSans.ttf", 35)
for filename, amount, face in [("decimal-risk.png", "93.27", risk_font), ("integer.png", "93", digit_font)]:
    single = Image.new("RGB", (1400, 180), "white")
    pen = ImageDraw.Draw(single)
    for i, row in enumerate([headers, ["2026/01/08", amount, "", "A1001"]]):
        for x, value in zip([30, 550, 805, 1040], row):
            pen.text((x, 5 + i * 90), value, fill="black", font=head_font if i == 0 else face)
    single.save(root / filename)

pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
page_size = (690, 200)


def pdf_line(c, row, y, header=False, wrong_column=False):
    c.setFont("STSong-Light" if header and chinese else "Helvetica", 22)
    for col, (x, value) in enumerate(zip([24, 245, 390, 525], row)):
        c.drawString(x + (95 if wrong_column and col == 1 else 0), y, value)


def page(c, head=True, only=None):
    if head:
        pdf_line(c, headers, 159, header=True)
    for i, row in enumerate(records if only is None else only):
        pdf_line(c, row, 106 - i * 53)


c = canvas.Canvas(str(root / "statement.pdf"), pagesize=page_size)
page(c)
c.save()
c = canvas.Canvas(str(root / "currency-title.pdf"), pagesize=(690, 250))
c.setFont("Helvetica", 19)
c.drawString(24, 215, "Bank Statement (USD)")
page(c)
c.save()
c = canvas.Canvas(str(root / "statement-scan.pdf"), pagesize=(690, 175))
c.drawImage(ImageReader(image), 0, 0, 690, 175)
c.save()

# 独审用的 53 号排版。只改最后一行，金额、余额和账号保持相同。
tail_title = "Note: This statement shows amounts and balances in "
for suffix, tail in [
    ("yuan", [tail_title + "yuan."]), ("page-number", [tail_title + "yuan."]), ("cents", [tail_title + "cents."]),
    ("usd", [tail_title + "US dollars."]), ("unknown", [tail_title + "widgets."]),
    ("amount", ["", "58.31"]), ("date", ["2026-01-14", "", "", "", "P54"]),
    ("summary-only", ["", "", "", "", "Amounts in yuan"]),
]:
    c = canvas.Canvas(str(root / ("tail-" + suffix + ".pdf")), pagesize=(735, 360), invariant=1)
    for i, row in enumerate([["Bank Statement"], ["Account No: 006058971234"],
                             ["Date", "Inflow", "Outflow", "Balance", "Ref"],
                             ["2026-01-13", "819.00", "", "2019.00", "P53"], tail]):
        c.setFont("Helvetica", 16 if len(row) == 1 else 18)
        for x, value in zip([28, 221, 345, 479, 636], row):
            c.drawString(x, 327-43*i, value)
    if suffix == "page-number":
        c.drawString(28, 112, "Page 1 of 1")
    c.save()

for suffix, note in [("yuan", "本表收支金额均以人民币元为单位" if chinese else "Amounts are in yuan"),
                     ("cents", "本表收支金额均以分为单位" if chinese else "Amounts are in cents"),
                     ("short-word", "All amounts are shown in yuan")]:
    footer_image = Image.new("RGB", (image.width, image.height + 105), "white")
    footer_image.paste(image)
    ImageDraw.Draw(footer_image).text((48, 348), note, font=digit_font if suffix == "short-word" else head_font, fill="black")
    footer_image.save(root / ("tail-photo-" + suffix + ".png"))
    c = canvas.Canvas(str(root / ("tail-scan-" + suffix + ".pdf")), pagesize=(690, footer_image.height/2))
    c.drawImage(ImageReader(footer_image), 0, 0, 690, footer_image.height/2)
    c.save()

# 表体始终是可选文字，图像页眉与页尾独立于表内金额。沿用独审反例的尺寸和字体。
def margin_banner(title, damage=False):
    from PIL import ImageFilter
    banner = Image.new("RGB", (1290, 100), "white")
    face = head_font if any(ord(char) > 127 for char in title) else old_font
    ImageDraw.Draw(banner).text((6, 5), title, fill="black", font=face)
    if damage:
        banner = banner.resize((80, 9)).resize(banner.size).filter(ImageFilter.GaussianBlur(5))
    return ImageReader(banner)


foreign = margin_banner("Currency: USD   Account No: 999988887777")
own = margin_banner("Currency: CNY   Account No: 001145671234")
wrong = margin_banner("Currency: CNY   Account No: 999988887777")
unit_fen = margin_banner("计量单位：分" if chinese else "Unit: fen")
unit_yuan = margin_banner("计量单位：人民币元" if chinese else "Unit: yuan")
decoration = ImageReader(Image.new("RGB", (1290, 100), "#5394a4"))
unread = margin_banner("Currency: USD   Account No: 999988887777", True)
fine_print = Image.new("RGB", (4000, 310), "white")
ImageDraw.Draw(fine_print).text((15, 15), "Currency: USD", fill="#a0a0a0")
for name, pages in [
    ("margin-usd", [(foreign, "header")]), ("margin-cny", [(own, "header")]),
    ("margin-account", [(wrong, "footer")]), ("margin-fen", [(unit_fen, "footer")]),
    ("margin-yuan", [(unit_yuan, "header")]), ("margin-unread", [(unread, "header")]),
    ("margin-decoration", [(decoration, "header")]),
    ("margin-fine-print", [(ImageReader(fine_print), "header")]),
    ("margin-side", [(foreign, "side")]),
    ("margin-repeated", [(own, "header"), (own, "footer"), (foreign, "footer")]),
]:
    c = canvas.Canvas(str(root / (name + ".pdf")), pagesize=(1400 if name == "margin-side" else 690, 260))
    for p, (banner, place) in enumerate(pages, start=1):
        x, y = {"header": (24, 192), "footer": (24, 8), "side": (650, 83)}[place]
        c.drawImage(banner, x, y, 645, 50)
        for i, row in enumerate([["Date", "Inflow", "Outflow", "Ref"], ["2026-01-30", "41.95", "", "P" + str(p)]]):
            c.setFont("Helvetica", 20)
            for x, value in zip([24, 245, 390, 525], row):
                c.drawString(x, 148 - i * 52, value)
        c.showPage()
    c.save()
c = canvas.Canvas(str(root / "continued.pdf"), pagesize=page_size)
page(c, only=records[:1])
c.showPage()
page(c, head=False, only=records[1:])
c.save()
c = canvas.Canvas(str(root / "unclear.pdf"), pagesize=page_size)
pdf_line(c, headers, 159, header=True)
pdf_line(c, records[0], 106, wrong_column=True)
c.save()
c = canvas.Canvas(str(root / "mixed.pdf"), pagesize=page_size)
page(c)
c.showPage()
c.setFont("Helvetica", 10)
c.drawString(15, 186, "Synthetic statement")
c.drawImage(ImageReader(image), 0, 0, 690, 175)
c.save()
