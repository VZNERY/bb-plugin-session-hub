"""Build the Session Hub agent icons: bb's own agent logo with a small clock badge, so a thread's Session Hub agent is
distinguishable from bb's built-in agent of the same name. Sources are the *.src.svg copies of bb's icons."""
import re
from pathlib import Path

HERE = Path(__file__).parent
BADGE = (
    '<circle cx="19" cy="19" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5"/>'
    '<path d="M19 16.9V19l1.4 1.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
)

for src in sorted(HERE.glob("*.src.svg")):
    name = src.name.removesuffix(".src.svg")
    text = src.read_text()
    open_tag = re.search(r"<svg\b[^>]*>", text).group(0)
    view_box = re.search(r'viewBox="([^"]+)"', open_tag).group(1)
    extra = " ".join(re.findall(r'\b(fill-rule|clip-rule)="[^"]+"', open_tag) and
                     re.findall(r'\b(?:fill-rule|clip-rule)="[^"]+"', open_tag))
    inner = text[text.index(open_tag) + len(open_tag): text.rindex("</svg>")]
    inner = re.sub(r"<title>.*?</title>", "", inner, flags=re.S)
    mask = f"hub-{name}-cut"
    out = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">\n'
        f"  <title>{name} (Session Hub)</title>\n"
        f'  <mask id="{mask}"><rect width="24" height="24" fill="#fff"/><circle cx="19" cy="19" r="6.2" fill="#000"/></mask>\n'
        f'  <g mask="url(#{mask})"><svg x="0" y="0" width="20" height="20" viewBox="{view_box}" {extra}>{inner}</svg></g>\n'
        f"  {BADGE}\n"
        f"</svg>\n"
    )
    (HERE / f"{name}.svg").write_text(out)
    print("wrote", name + ".svg")
