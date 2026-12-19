from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
import html
import json
import os
import xml.etree.ElementTree as ET
import zipfile

from src.common import count_leading_characters, make_dir, paragraph, SECTION_HEADER


PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_PATH = os.path.join(PROJECT_ROOT, 'data')
DATA_DOCX = os.path.join(DATA_PATH, 'The Painted Lands_ Rulebook.docx')
DATA_TXT = os.path.join(DATA_PATH, 'data.txt')
RULEBOOK_PATH = os.path.join(PROJECT_ROOT, 'rulebook')

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
NS = {'w': W_NS}


@dataclass
class DocItem:
    """Structured element extracted from the .docx preserving headings, lists, and tables."""
    kind: str  # 'paragraph' | 'heading' | 'list' | 'table'
    text: str = ''
    level: int = 0  # list ilvl (0..N) or heading level (1..4)
    rows: list[list[str]] | None = None


def _fix_quotes(obj):
    if isinstance(obj, str):
        return (
            obj.replace('\u201C', '"')
            .replace('\u201D', '"')
            .replace('\u2018', "'")
            .replace('\u2019', "'")
        )
    elif isinstance(obj, list):
        return [_fix_quotes(o) for o in obj]
    elif isinstance(obj, dict):
        return {_fix_quotes(k): _fix_quotes(v) for k, v in obj.items()}
    else:
        return obj


def _extract_paragraph_text(p_el: ET.Element) -> str:
    parts: list[str] = []
    for node in p_el.iter():
        tag = node.tag.split('}')[-1]
        if tag == 't' and node.text:
            parts.append(node.text)
        elif tag == 'tab':
            parts.append('\t')
        elif tag == 'br':
            parts.append('\n')
    return _fix_quotes(''.join(parts))


def _extract_paragraph_meta(p_el: ET.Element) -> tuple[str | None, int | None]:
    pPr = p_el.find('w:pPr', NS)
    if pPr is None:
        return None, None
    style_el = pPr.find('w:pStyle', NS)
    style = style_el.attrib.get(f'{{{W_NS}}}val') if style_el is not None else None
    numPr = pPr.find('w:numPr', NS)
    ilvl = None
    if numPr is not None:
        ilvl_el = numPr.find('w:ilvl', NS)
        ilvl = int(ilvl_el.attrib.get(f'{{{W_NS}}}val', '0')) if ilvl_el is not None else 0
    return style, ilvl


def _is_move_table(tbl_el: ET.Element) -> bool:
    """Move tables are 4-row tables whose first cell is the integer move order."""
    rows = tbl_el.findall('w:tr', NS)
    if len(rows) != 4:
        return False
    cells = rows[0].findall('w:tc', NS)
    if not cells:
        return False
    first_text = _extract_paragraph_text(cells[0]).strip()
    try:
        int(first_text)
        return True
    except ValueError:
        return False


def _read_docx_items(docx_path: str) -> list[DocItem]:
    """Read document.xml directly so Word heading styles, list nesting levels, and tables survive."""
    with zipfile.ZipFile(docx_path) as z:
        root = ET.fromstring(z.read('word/document.xml'))

    body = root.find('w:body', NS)
    if body is None:
        raise ValueError('Missing w:body in docx')

    items: list[DocItem] = []

    def append_paragraph(p_el: ET.Element):
        raw = _extract_paragraph_text(p_el)
        if not raw.strip() or raw.strip() == '________________':
            return
        style, ilvl = _extract_paragraph_meta(p_el)
        # Preserve leading tabs for paragraph indentation, split on soft line breaks (<w:br/>)
        for subline in raw.splitlines():
            if not subline.strip() or subline.strip() == '________________':
                continue
            if ilvl is not None:
                items.append(DocItem(kind='list', text=subline.strip(), level=ilvl))
            elif style and style.startswith('Heading'):
                try:
                    h_lvl = int(style.replace('Heading', ''))
                except ValueError:
                    h_lvl = 2
                items.append(DocItem(kind='heading', text=subline.strip(), level=h_lvl))
            else:
                items.append(DocItem(kind='paragraph', text=subline))

    for child in body:
        tag = child.tag.split('}')[-1]
        if tag == 'p':
            append_paragraph(child)
        elif tag == 'tbl':
            if _is_move_table(child):
                # Emit each paragraph inside the move table with its real list ilvl
                for row in child.findall('w:tr', NS):
                    for tc in row.findall('w:tc', NS):
                        for p_el in tc.findall('w:p', NS):
                            append_paragraph(p_el)
            else:
                # Non-move prose table (e.g. Attack Roll Calculations): preserve full table rows/cells
                table_rows: list[list[str]] = []
                for row in child.findall('w:tr', NS):
                    row_cells: list[str] = []
                    for tc in row.findall('w:tc', NS):
                        cell_lines = [
                            _extract_paragraph_text(p).strip()
                            for p in tc.findall('w:p', NS)
                            if _extract_paragraph_text(p).strip()
                        ]
                        row_cells.append(' '.join(cell_lines))
                    if any(row_cells):
                        table_rows.append(row_cells)
                if table_rows:
                    items.append(DocItem(kind='table', rows=table_rows))

    return items


def _render_html_table(rows: list[list[str]]) -> str:
    out = ['<br>\n<table class="visible-table bordered">\n']
    for row_idx, cells in enumerate(rows):
        out.append('    <tr class="center bordered">\n')
        for col_idx, cell in enumerate(cells):
            escaped = html.escape(cell)
            if row_idx == 0:
                out.append(f'        <td class="center bordered narrow"><b>{escaped}</b></td>\n')
            elif col_idx == 0:
                out.append(f'        <td class="center bordered narrow">{escaped}</td>\n')
            else:
                out.append(f'        <td class="left bordered">{escaped}</td>\n')
        out.append('    </tr>\n')
    out.append('</table>\n<br>\n')
    return ''.join(out)


def _write_section(f, section: list[DocItem], heading_depth: int = 3):
    in_list_depth = -1

    def close_lists(target_depth: int = -1):
        nonlocal in_list_depth
        while in_list_depth > target_depth:
            f.write('</li>\n</ul>\n')
            in_list_depth -= 1

    for item in section:
        if item.kind == 'list':
            lvl = item.level
            if in_list_depth == -1:
                f.write('<ul>\n')
                for _ in range(lvl):
                    f.write('<li><ul>\n')
                f.write(f'<li>{html.escape(item.text)}')
                in_list_depth = lvl
            elif lvl == in_list_depth:
                f.write(f'</li>\n<li>{html.escape(item.text)}')
            elif lvl > in_list_depth:
                for _ in range(lvl - in_list_depth):
                    f.write('\n<ul>\n')
                f.write(f'<li>{html.escape(item.text)}')
                in_list_depth = lvl
            else:
                close_lists(lvl)
                f.write(f'</li>\n<li>{html.escape(item.text)}')
            continue

        close_lists(-1)

        if item.kind == 'table' and item.rows:
            f.write(_render_html_table(item.rows))
        elif item.kind == 'heading':
            lvl = min(6, max(heading_depth, 3))
            f.write(SECTION_HEADER.format(name=item.text, level=f'h{lvl}'))
        else:
            f.write(paragraph(item.text))

    close_lists(-1)
    f.write('<br>\n')


def _items_to_sections(items: list[DocItem], section_headers):
    header_list = list(section_headers)
    section_indices = []
    for index, item in enumerate(items):
        if item.kind != 'table' and item.text.strip() in header_list:
            section_indices.append(index)

    assert len(header_list) == len(section_indices), (
        f'Expected {len(header_list)} headers ({header_list}), found {len(section_indices)}: '
        f'{[items[i].text for i in section_indices]}'
    )

    preface = items[0:section_indices[0]] if section_indices[0] != 0 else None

    sections = OrderedDict()
    for i, start_index in enumerate(section_indices):
        section_title = items[start_index].text.strip()
        end_index = section_indices[i + 1] if i + 1 < len(section_indices) else len(items)
        sections[section_title] = items[start_index + 1:end_index]

    assert len(header_list) == len(sections)
    return preface, sections


def _process_subsection(log, f, outline, section: list[DocItem], depth: int):
    if outline is None:
        _write_section(f, section, heading_depth=depth)
    else:
        preface, subsections = _items_to_sections(section, outline.keys())
        if preface is not None:
            _write_section(f, preface, heading_depth=depth)
        for subsection_header, subsection in subsections.items():
            log(f'Parsing subsection "{subsection_header}"')
            f.write(SECTION_HEADER.format(name=subsection_header, level='h' + str(depth)))
            _process_subsection(log, f, outline[subsection_header], subsection, depth + 1)


def _find_item_index(items: list[DocItem], keys: list[str]) -> int:
    for i, item in enumerate(items):
        stripped = item.text.strip()
        if any(stripped.startswith(key) for key in keys):
            return i
    raise ValueError(f'{keys} not found in given items, {[it.text for it in items]}')


def _convert_bulleted_items(items: list[DocItem]) -> list[str]:
    out: list[str] = []
    # Normalize minimum list level in this block to 0 so top-level bullets always start with "* "
    list_levels = [it.level for it in items if it.kind == 'list']
    base_level = min(list_levels) if list_levels else 0

    for item in items:
        if item.kind == 'list':
            depth = max(0, item.level - base_level)
        else:
            depth = count_leading_characters(item.text, '\t')
        indent = ' ' * (depth * 2)
        text = item.text.strip()
        if text.startswith('- '):
            text = text[2:].strip()
        out.append(f'{indent}* {text}')

    return out


def _parse_move_block(log, items: list[DocItem]) -> dict:
    order = items[0].text.strip()
    name = items[1].text.strip()

    poise_requirement_index = _find_item_index(items, ['Poise Requirement'])
    poise_cost_index = _find_item_index(items, ['Poise Cost', 'Poise Gain'])
    additional_requirements_index = _find_item_index(items, ['Additional Requirements'])
    effects_index = _find_item_index(items, ['Effects'])

    poise_requirement = items[poise_requirement_index].text.split(':', 1)[1].strip()
    poise_cost = items[poise_cost_index].text.split(':', 1)[1].strip()

    description = [it.text.strip() for it in items[poise_cost_index + 1:additional_requirements_index]]

    additional_requirements_items = items[additional_requirements_index + 1:effects_index]
    if len(additional_requirements_items) == 0:
        inline_req = items[additional_requirements_index].text.split(':', 1)[1].strip() if ':' in items[additional_requirements_index].text else ''
        if inline_req and inline_req.lower() != 'none':
            additional_requirements_lines = [f'* {inline_req}']
        else:
            additional_requirements_lines = []
    else:
        additional_requirements_lines = _convert_bulleted_items(additional_requirements_items)

    effects_items = items[effects_index + 1:]
    if len(effects_items) == 0:
        if 'Effects: None' not in items[effects_index].text:
            log(f'Unexpected effects in {name}')
        effects_lines: list[str] = []
    else:
        effects_lines = _convert_bulleted_items(effects_items)

    return {
        'order': order,
        'name': name,
        'poise_requirement': poise_requirement,
        'poise_cost': poise_cost,
        'description': description,
        'additional_requirements': additional_requirements_lines,
        'effects': effects_lines,
    }


def _process_moveset(log, section_title: str, section: list[DocItem]):
    block_indices = []
    for index, item in enumerate(section):
        try:
            int(item.text.strip())
            block_indices.append(index)
        except ValueError:
            pass

    move_blocks = []
    for i, start_index in enumerate(block_indices):
        end_index = block_indices[i + 1] if i + 1 < len(block_indices) else len(section)
        move_blocks.append(section[start_index:end_index])

    moves = [_parse_move_block(log, block) for block in move_blocks]
    moves.sort(key=lambda move: int(move['order']))

    section_file_name = section_title.lower().replace(' ', '_') + '.json'
    with open(os.path.join(RULEBOOK_PATH, section_file_name), 'w', encoding='utf-8') as f:
        json.dump(moves, f, indent=4)


def _record_outline(outline):
    abbreviated_outline = {}
    for level1, level2 in outline.items():
        if isinstance(level2, OrderedDict):
            level2 = [str(key) for key in level2.keys()]
        else:
            level2 = None
        abbreviated_outline[level1] = level2

    with open(os.path.join(RULEBOOK_PATH, 'outline.json'), 'w', encoding='utf-8') as f:
        json.dump(abbreviated_outline, f, indent=4)


OUTLINE = OrderedDict()
OUTLINE['Foreword'] = None
OUTLINE['Design Goals'] = OrderedDict()
OUTLINE['Design Goals']['Simplicity'] = None
OUTLINE['Design Goals']['Flavor'] = None
OUTLINE['Design Goals']['Skill'] = None
OUTLINE['Design Goals']['Fiction First'] = None
OUTLINE['Setting'] = None
OUTLINE['System Basics'] = OrderedDict()
OUTLINE['System Basics']['Skill Tests'] = None
OUTLINE['System Basics']['Combat'] = None
OUTLINE['System Basics']['Pre-Combat Gearing'] = None
OUTLINE['System Basics']['Attack Roll Calculations'] = None
OUTLINE['System Basics']['Position'] = None
OUTLINE['System Basics']['Magic'] = None
OUTLINE['System Basics']['Poise Rerolls and Rests'] = None
OUTLINE['Character Creation'] = None
OUTLINE['Skills'] = OrderedDict()
OUTLINE['Skills']['Weapon Skills'] = OrderedDict()
OUTLINE['Skills']['Weapon Skills']['Axes'] = None
OUTLINE['Skills']['Weapon Skills']['Blunt'] = None
OUTLINE['Skills']['Weapon Skills']['Longblades'] = None
OUTLINE['Skills']['Weapon Skills']['Polearms'] = None
OUTLINE['Skills']['Weapon Skills']['Ranged'] = None
OUTLINE['Skills']['Weapon Skills']['Shortblades'] = None
OUTLINE['Skills']['Vagabond Skills'] = OrderedDict()
OUTLINE['Skills']['Vagabond Skills']['Vigor'] = None
OUTLINE['Skills']['Vagabond Skills']['Finesse'] = None
OUTLINE['Skills']['Vagabond Skills']['Intellect'] = None
OUTLINE['Skills']['Vagabond Skills']['Judgment'] = None
OUTLINE['Skills']['Vagabond Skills']['Allure'] = None
OUTLINE['Skills']['Vagabond Skills']['Edge'] = None
OUTLINE['Skills']['Magic Skills'] = OrderedDict()
OUTLINE['Skills']['Magic Skills']['Earthcalling'] = None
OUTLINE['Skills']['Magic Skills']['Spiritwresting'] = None
OUTLINE['Longblades Moveset'] = _process_moveset
OUTLINE['Axes Moveset'] = _process_moveset
OUTLINE['Blunt Weapons Moveset'] = _process_moveset
OUTLINE['Polearms Moveset'] = _process_moveset
OUTLINE['Ranged Weapons Moveset'] = _process_moveset
OUTLINE['Shortblades Moveset'] = _process_moveset
OUTLINE['Earthcalling Spellbook'] = None
OUTLINE['Spiritwresting Spellbook'] = None


def parse_data(log):
    log('Parsing .docx rulebook')

    make_dir(DATA_PATH)
    make_dir(RULEBOOK_PATH)

    items = _read_docx_items(DATA_DOCX)

    # Write human-readable debug dump to data/data.txt preserving list indentation
    with open(DATA_TXT, 'w', encoding='utf-8') as f:
        for item in items:
            if item.kind == 'list':
                f.write('\t' * item.level + item.text + '\n')
            elif item.kind == 'table' and item.rows:
                for row in item.rows:
                    f.write(' | '.join(row) + '\n')
            else:
                f.write(item.text + '\n')

    # Ignore title page ("The Painted Lands", subtitle)
    items = items[2:]

    preface, sections = _items_to_sections(items, OUTLINE.keys())

    for section_title, section in sections.items():
        log(f'Parsing rulebook section "{section_title}"')

        if isinstance(OUTLINE[section_title], Callable):
            OUTLINE[section_title](log, section_title, section)
            continue

        section_file_name = section_title.lower().replace(' ', '_') + '.html'
        with open(os.path.join(RULEBOOK_PATH, section_file_name), 'w', encoding='utf-8') as f:
            f.write(SECTION_HEADER.format(name=section_title, level='h2'))
            if preface is not None:
                _write_section(f, preface)
            _process_subsection(log, f, OUTLINE[section_title], section, depth=3)

    _record_outline(OUTLINE)

    log('Parsed rulebook text')
