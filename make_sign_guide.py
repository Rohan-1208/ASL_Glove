"""Build Sign_Guide.docx: a picture of every hand shape and what it says, for one hand and for both.

    python make_sign_guide.py

Reads the phrases from data/main.js (SIGNS, LEFT_SENTENCES, RIGHT_AUDIENCE), so rerun it after
changing a phrase there. Needs Pillow and python-docx.
"""
import re
import tempfile
from pathlib import Path

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor
from PIL import Image, ImageDraw

ROOT = Path(__file__).parent
SHAPES = [format(i, '05b') for i in range(32)]  # thumb, index, middle, ring, pinky; 1 = straight, 0 = bent
SKIN, BENT, INK = (232, 178, 146), (230, 0, 126), (29, 12, 23)


def table(name):
    """Read one '00000': 'text' table from main.js."""
    src = (ROOT / 'data' / 'main.js').read_text(encoding='utf-8')
    start = src.index(f'const {name} = {{')
    block = src[start:src.index('\n}', start)]
    found = dict((k, v) for k, _, v in re.findall(r"'([01]{5})':\s*(['\"])(.*?)\2", block))
    assert sorted(found) == SHAPES, f'{name} does not cover all 32 shapes'
    return found


def draw_hand(shape, left, path):
    """Palm facing the viewer: a right hand has its thumb on the viewer's left, a left hand on the right."""
    img = Image.new('RGBA', (220, 250), (0, 0, 0, 0))  # transparent: doesn't cover table borders
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((50, 120, 170, 235), 28, fill=SKIN, outline=INK, width=3)  # palm
    for i, x in enumerate((54, 84, 114, 144)):  # index .. pinky
        straight = shape[i + 1] == '1'
        top = (40, 22, 34, 58)[i] if straight else 96
        d.rounded_rectangle((x, top, x + 24, 140), 12, fill=SKIN if straight else BENT, outline=INK, width=3)
        if not straight:
            d.line((x + 4, 118, x + 20, 118), fill=INK, width=3)  # knuckle fold
    if shape[0] == '1':
        thumb = [(52, 200), (12, 128), (34, 116), (78, 170)]  # sticking out
    else:
        thumb = [(54, 205), (60, 160), (120, 168), (110, 196)]  # folded across the palm
    d.polygon(thumb, fill=SKIN if shape[0] == '1' else BENT, outline=INK, width=3)
    img = img.crop((9, 19, 173, 239))  # same box for every shape, so all hands are drawn to one scale
    if left:
        img = img.transpose(Image.FLIP_LEFT_RIGHT)
    img.save(path)


def shade(cell, hex_color):
    shd = OxmlElement('w:shd')
    shd.set(qn('w:val'), 'clear')
    shd.set(qn('w:color'), 'auto')
    shd.set(qn('w:fill'), hex_color)
    cell._tc.get_or_add_tcPr().append(shd)


def grid(doc, header, rows, widths):
    """rows: lists of str or Path (image). Header row repeats on every page."""
    t = doc.add_table(rows=1, cols=len(header))
    t.style = 'Table Grid'
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for cell, text, w in zip(t.rows[0].cells, header, widths):
        cell.width = Inches(w)
        run = cell.paragraphs[0].add_run(text)
        run.bold = True
        run.font.color.rgb = RGBColor(255, 255, 255)
        shade(cell, '1D0C17')
    tr_pr = t.rows[0]._tr.get_or_add_trPr()
    repeat = OxmlElement('w:tblHeader')
    repeat.set(qn('w:val'), 'true')
    tr_pr.append(repeat)
    for row in rows:
        cells = t.add_row().cells
        for cell, value, w in zip(cells, row, widths):
            cell.width = Inches(w)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            p = cell.paragraphs[0]
            p.paragraph_format.space_before = p.paragraph_format.space_after = Pt(3)
            if isinstance(value, Path):
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                p.add_run().add_picture(str(value), height=Inches(0.55))
            else:
                p.add_run(value)
    return t


def code(shape):
    return 'wave' if shape == 'wave' else ' '.join(shape)


def main():
    signs, sentences, audience = table('SIGNS'), table('LEFT_SENTENCES'), table('RIGHT_AUDIENCE')
    tmp = Path(tempfile.mkdtemp())
    pic = {}
    for side in ('left', 'right'):
        for s in SHAPES:
            pic[side, s] = tmp / f'{side}-{s}.png'
            draw_hand(s, side == 'left', pic[side, s])

    def pair_phrase(l, r):  # same rule as pairPhrase() in main.js
        q = sentences[l].endswith('?')
        base = sentences[l][:-1] if q else sentences[l]
        return base + (f', {audience[r]}' if audience[r] else '') + ('?' if q else '.')

    doc = Document()
    section = doc.sections[0]
    section.page_width, section.page_height = Inches(8.5), Inches(11)
    for side in ('left_margin', 'right_margin', 'top_margin', 'bottom_margin'):
        setattr(section, side, Inches(0.8))
    doc.styles['Normal'].font.name = 'Arial'
    doc.styles['Normal'].font.size = Pt(11)
    for name in ('Title', 'Heading 1', 'Heading 2'):
        doc.styles[name].font.name = 'Arial'
        doc.styles[name].font.color.rgb = RGBColor(0x1D, 0x0C, 0x17)

    doc.add_heading('Glove Translator: Sign Guide', 0)
    doc.add_paragraph(
        'Every hand shape the gloves understand, and what each one says. Hold a shape for about a '
        'second and the dashboard shows and speaks it. Pink fingers are bent, skin-coloured fingers are straight.')
    doc.add_paragraph(
        'Shape codes read thumb, index, middle, ring, pinky: 1 = straight, 0 = bent. '
        'Pictures show the palm facing the audience.')

    doc.add_heading('1. One glove connected', 1)
    doc.add_paragraph(
        'With only one glove plugged in, either hand gives these 32 words. '
        'Waving the hand says "Bye". Pictures show the right hand; the left hand is its mirror image.')
    grid(doc, ['Right hand', 'Left hand', 'Shape', 'Says'],
         [[pic['right', s], pic['left', s], code(s), signs[s]] for s in SHAPES] + [['', '', 'wave', 'Bye']],
         [1.3, 1.3, 1.4, 2.9])

    doc.add_page_break()
    doc.add_heading('2. Both gloves connected', 1)
    doc.add_paragraph(
        'With both gloves plugged in, the left hand picks the sentence and the right hand picks who it is '
        'said to. Right hand open (1 1 1 1 1) says the sentence on its own. Waving either hand says "Bye"; '
        'waving both says "Goodbye, everyone."')
    doc.add_heading('Left hand: the sentence', 2)
    grid(doc, ['Left hand', 'Shape', 'Sentence'],
         [[pic['left', s], code(s), sentences[s]] for s in SHAPES], [1.3, 1.6, 4.0])
    doc.add_heading('Right hand: who it is for', 2)
    grid(doc, ['Right hand', 'Shape', 'Said to'],
         [[pic['right', s], code(s), audience[s] or '(no one: the sentence alone)'] for s in SHAPES], [1.3, 1.6, 4.0])

    doc.add_page_break()
    doc.add_heading('3. Every two-hand combination', 1)
    doc.add_paragraph('All 1,024 combinations, grouped by the left hand.')
    for l in SHAPES:
        doc.add_heading(f'Left hand {code(l)}: "{sentences[l]}"', 2)
        grid(doc, ['Left hand', 'Right hand', 'Right shape', 'Says'],
             [[pic['left', l], pic['right', r], code(r), pair_phrase(l, r)] for r in SHAPES], [1.2, 1.2, 1.4, 3.1])

    out = ROOT / 'Sign_Guide.docx'
    doc.save(out)
    print(f'Wrote {out}')


if __name__ == '__main__':
    main()
