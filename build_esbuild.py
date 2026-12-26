#!/usr/bin/env python3
import os
import re
import json
import glob
import subprocess
import argparse
import sys

try:
    from build_stamp import get_build_stamp
except ImportError:  # invoked from a cwd where the script dir isn't on sys.path
    import importlib.util
    _spec = importlib.util.spec_from_file_location(
        "build_stamp", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build_stamp.py"))
    _mod = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
    get_build_stamp = _mod.get_build_stamp

MAX_KB_FILE_BYTES = 512 * 1024

# Placeholder for the document's real </body>, reserved before any generated
# payload is inlined. See reserve_body_anchor() for why this exists.
BODY_MARKER = '<!--ION-BODY-END-->'


def reserve_body_anchor(html):
    """Mark the document's real </body> once, up front, before any payload is
    inlined; every generated block is then spliced in front of that marker.

    Later steps must NOT search for '</body>' again. The bundled JS contains a
    literal '</body>' (modules/viewer_host.js builds a viewer iframe srcdoc),
    so once step 2 has inlined the bundle the FIRST '</body>' in the string is
    inside a JS template literal, not the end of the document. Inserting there
    buries the block inside the <script type="module"> element, which makes the
    browser end the bundle at that block's </script> and dump the remaining
    ~1.7k lines of minified JS onto the page.
    """
    marked, n = re.subn(r'(?i)</body\s*>', BODY_MARKER + '</body>', html, 1)
    if not n:
        print("  [WARN] template has no </body>; appending generated blocks at end")
        return html + BODY_MARKER
    return marked


def splice_before_body(html, block):
    """Insert a generated block just inside </body>, after any blocks already
    spliced (so script order is preserved)."""
    if BODY_MARKER in html:
        return html.replace(BODY_MARKER, block + BODY_MARKER, 1)
    # Fallback for html that never went through reserve_body_anchor().
    return html.replace('</body>', block + '</body>', 1)


def drop_body_anchor(html):
    """Remove the marker; called once, immediately before writing the output."""
    return html.replace(BODY_MARKER, '')


def parse_kb_frontmatter(text):
    """Minimal mirror of unpacked/js/modules/skills_core.js parseFrontmatter():
    `key: value` lines (with indented continuations) between --- fences.
    Only the keys the start screen needs are kept."""
    result = {}
    match = re.match(r'^---\r?\n([\s\S]*?)\r?\n---\r?\n?', text)
    if not match:
        return result
    current_key = None
    current_val = []
    for line in match.group(1).split('\n'):
        kv = re.match(r'^([a-zA-Z0-9_-]+)\s*:\s*(.*)$', line)
        if kv:
            if current_key:
                result[current_key] = ' '.join(current_val).strip()
            current_key = kv.group(1).lower()
            val = kv.group(2).strip()
            current_val = [val] if val else []
        elif current_key and line[:1] in (' ', '\t'):
            current_val.append(line.strip())
    if current_key:
        result[current_key] = ' '.join(current_val).strip()
    for k in list(result):
        v = result[k]
        if v.startswith('>') or v.startswith('|'):
            v = v[1:].strip()
        result[k] = v.strip('\"\'').strip()
    return result


def strip_frontmatter(text):
    return re.sub(r'^---\r?\n[\s\S]*?\r?\n---\r?\n?', '', text, count=1)


def collect_kb_docs(kb_dir):
    """Read kb/*.md into the payload embedded in the single-file build.
    Returns [] when the folder is absent or unreadable — the build must not fail."""
    docs = []
    if not kb_dir or not os.path.isdir(kb_dir):
        return docs
    for path in sorted(glob.glob(os.path.join(kb_dir, '*.md'))):
        try:
            if os.path.getsize(path) > MAX_KB_FILE_BYTES:
                print(f"  [KB] Skipping oversized doc {os.path.basename(path)}")
                continue
            with open(path, 'r', encoding='utf-8') as f:
                raw = f.read()
        except OSError as e:
            print(f"  [KB] Could not read {path}: {e}")
            continue
        meta = parse_kb_frontmatter(raw)
        stem = os.path.splitext(os.path.basename(path))[0]
        slug = re.sub(r'[^a-z0-9_-]', '-', stem.lower())
        try:
            order = int((meta.get('order') or '100').strip())
        except ValueError:
            order = 100
        docs.append({
            'slug': slug,
            'title': meta.get('title') or stem,
            'tab': meta.get('tab') or slug,
            'order': order,
            'summary': meta.get('summary') or '',
            'path': os.path.basename(path),
            'body': strip_frontmatter(raw).strip(),
        })
    docs.sort(key=lambda d: (d['order'], d['title']))
    return docs


def inline_kb_docs(html, kb_dir):
    """Inject the kb/ markdown as one JSON <script> block before </body>, so the
    static single-file build ships the real docs and kb/ stays the source of
    truth. Silent no-op when kb/ is missing."""
    docs = collect_kb_docs(kb_dir)
    if not docs:
        return html
    payload = json.dumps({'generatedFrom': 'kb/', 'docs': docs}, ensure_ascii=True)
    # Same discipline as the tool inlining below: the payload must never be able
    # to close its own tag. '</' -> '<\/' keeps a literal '</script' out of it.
    payload = payload.replace('</', '<\\/')
    # ...and a doc containing '<!--' would put the script element into HTML's
    # "escaped" state, where </script> no longer terminates it and the rest of
    # the page gets swallowed. \u0021 is '!', so the parsed text is unchanged.
    payload = payload.replace('<!--', '<\\u0021--')
    block = ('<script id="kb-embedded" type="application/json">'
             + payload + '</script>\n')
    print(f"  [KB] Inlining {len(docs)} docs")
    return splice_before_body(html, block)


def inline_build_stamp(html, stamp):
    """Inject the git build stamp (short rev + commit date) as one JSON
    <script> block before </body>, so the single-file build's About tab
    shows the same rev/date the unpacked server advertises via
    /api/server/info. Same breakout escaping as inline_kb_docs."""
    payload = json.dumps(stamp, ensure_ascii=True).replace('</', '<\\/')
    block = ('<script id="build-stamp" type="application/json">'
             + payload + '</script>\n')
    print(f"  [STAMP] rev={stamp.get('rev')} date={stamp.get('date')}")
    return splice_before_body(html, block)

def build_with_esbuild(template_path, out_path, kb_dir=None):
    unpacked_dir = os.path.dirname(os.path.abspath(template_path))
    with open(template_path, 'r', encoding='utf-8') as f:
        html = f.read()

    # Reserve the real </body> before anything is inlined, so steps 2 and 4 can
    # splice without re-finding an anchor that generated content may contain.
    html = reserve_body_anchor(html)

    print("🚀 Packing with esbuild...")

    # 1. Bundle CSS
    def replace_css(match):
        indent = match.group(1)
        id_attr = f' id="{match.group(2)}"' if match.group(2) else ''
        href = match.group(3)
        css_path = os.path.join(unpacked_dir, href)
        print(f"  [CSS] Bundling {href}")
        
        try:
            result = subprocess.run(
                ['esbuild', css_path, '--bundle', '--minify'],
                capture_output=True, text=True, check=True
            )
            css_content = result.stdout.strip()
            return f'{indent}<style{id_attr}>\n{indent}{css_content}\n{indent}</style>\n'
        except subprocess.CalledProcessError as e:
            print(f"❌ ESBuild Error (CSS):\n{e.stderr}")
            sys.exit(1)

    html = re.sub(
        r'^([ \t]*)<link(?: id="([^"]+)")?\s+rel="stylesheet"\s+href="\./([^"]+)">[ \t]*\n?',
        replace_css,
        html,
        flags=re.MULTILINE
    )

    # 2. Bundle JS Modules
    js_modules = []
    def collect_js(match):
        src = match.group(3)
        js_modules.append(src)
        return "" # remove the original tag from HTML

    html = re.sub(
        r'^([ \t]*)<script type="module"(?: id="([^"]+)")? src="\./([^"]+)"></script>[ \t]*\n?',
        collect_js,
        html,
        flags=re.MULTILINE
    )

    if js_modules:
        print(f"  [JS] Bundling {len(js_modules)} entry points into a single payload...")
        # Create a dynamic entry point importing all JS sequentially
        import_statements = "\n".join([f'import "./{src.replace(chr(92), "/")}";' for src in js_modules])
        entry_file = os.path.join(unpacked_dir, '_temp_entry.js')
        
        with open(entry_file, 'w', encoding='utf-8') as ef:
            ef.write(import_statements)
            
        try:
            result = subprocess.run(
                ['esbuild', '_temp_entry.js', '--bundle', '--minify', '--format=esm', '--target=es2020'],
                cwd=unpacked_dir, 
                capture_output=True, 
                text=True,
                check=True
            )
            bundled_js = result.stdout.strip()
            # Insert the bundled JS right before </body> to ensure synchronous order and clean DOM parsing.
            # Splice at the reserved marker: bundled_js may itself contain
            # '</body>' (see reserve_body_anchor), so '</body>' is not a safe
            # search target here.
            bundle_tag = f'<script type="module">\n{bundled_js}\n</script>\n'
            html = splice_before_body(html, bundle_tag)
        except subprocess.CalledProcessError as e:
            print(f"❌ ESBuild Error (JS):\n{e.stderr}")
            sys.exit(1)
        except FileNotFoundError:
            print("❌ ESBuild not found. Please ensure it is installed and in your PATH.")
            sys.exit(1)
        finally:
            if os.path.exists(entry_file):
                os.remove(entry_file)

    # 3. Inline Built-in Tools
    def replace_tools(match):
        indent = match.group(1)
        attrs = match.group(2)
        src = match.group(3)
        tool_path = os.path.join(unpacked_dir, src)
        print(f"  [TOOL] Inlining {src}")
        with open(tool_path, 'r', encoding='utf-8') as tf:
            content = tf.read().strip()
        # Ensure we don't accidentally close the script block early
        content = content.replace('</script>', '<\\/script>')
        return f'{indent}<script{attrs}>\n{content}\n{indent}</script>\n'

    html = re.sub(
        r'^([ \t]*)<script( type="text/plain"[^>]*) src="\./([^"]+)"></script>[ \t]*\n?',
        replace_tools,
        html,
        flags=re.MULTILINE
    )

    # 4. Inline Knowledge-Base Markdown (kb/*.md) so the single-file build ships
    #    real docs in the Welcome panel. Resolved relative to the template dir
    #    unless an absolute/relative path was passed with --kb-dir.
    try:
        if kb_dir is None:
            kb_dir = os.path.join(unpacked_dir, '..', 'kb')
        elif not os.path.isabs(kb_dir):
            kb_dir = os.path.join(os.path.dirname(os.path.abspath(template_path)), kb_dir)
        html = inline_kb_docs(html, kb_dir)
    except Exception as e:  # never fail the build over docs
        print(f"  [KB] Skipped ({e})")

    # 4b. Bake the git build stamp so the About tab works without a server.
    #     get_build_stamp() itself never raises; still guard the splice.
    try:
        html = inline_build_stamp(html, get_build_stamp(unpacked_dir))
    except Exception as e:  # never fail the build over the stamp
        print(f"  [STAMP] Skipped ({e})")

    html = drop_body_anchor(html)

    with open(out_path, 'w', encoding='utf-8') as f:
        f.write(html)
    print(f"✅ Successfully packed to {out_path}")

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description="Pack monolithic HTML application using esbuild.")
    parser.add_argument('--template', default='unpacked/index.template.html', help='Path to index.template.html')
    parser.add_argument('--out', default='index.html', help='Output HTML file path')
    parser.add_argument('--kb-dir', default=None,
                        help="Directory of kb/*.md docs to inline into the build "
                             "(default: ../kb relative to the template). A missing "
                             "directory is skipped silently.")
    args = parser.parse_args()
    build_with_esbuild(args.template, args.out, kb_dir=args.kb_dir)