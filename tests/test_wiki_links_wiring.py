"""Source/wiring checks for wiki-style [[target]] links in the Markdown preview.

These are lightweight contract tests over the real sources (no DOM, no ES module
execution): they pin the few stable wiring points that make the feature work
end to end. Behavior itself is verified by tests/test_wiki_links.html in a
browser. Kept deliberately small so routine refactors do not break them.
"""

import os
import re
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)
MODULES_DIR = os.path.join(WORKBENCH_DIR, "unpacked", "js", "modules")

CHAT_RENDER = os.path.join(MODULES_DIR, "chat_render.js")
UI_LAYOUT = os.path.join(MODULES_DIR, "ui_layout.js")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _slice_between(source, start_marker, end_marker):
    """Return the text between two markers (inclusive of start, exclusive of end)."""
    start = source.index(start_marker)
    end = source.index(end_marker, start + len(start_marker))
    return source[start:end]


class TestPreviewOptIn(unittest.TestCase):
    def test_update_markdown_preview_passes_wiki_optin_and_filepath(self):
        src = _read(UI_LAYOUT)
        snippet = _slice_between(
            src,
            "async function updateMarkdownPreview(",
            "// --- AST_EXPORTS_START ---\nwindow.updateMarkdownPreview",
        )
        self.assertIn(
            "window.formatMarkdownSnippet(latestContent, filepath, { wikiLinks: true, renderFrontmatter: true })",
            snippet,
            "updateMarkdownPreview must pass the current file path as basePath and "
            "opt in to wiki links and frontmatter rendering",
        )

    def test_format_markdown_snippet_threads_opts_to_inline_markdown(self):
        src = _read(CHAT_RENDER)
        snippet = _slice_between(
            src,
            "function formatMarkdownSnippet(",
            "// --- AST_EXPORTS_START ---\nwindow.formatMarkdownSnippet",
        )
        self.assertIn("function formatMarkdownSnippet(text, basePath = \"\", opts = {})", snippet)
        # Every block-level call site must forward opts.
        calls = re.findall(r"inlineMarkdown\(([^)]*)\)", snippet)
        self.assertTrue(calls, "formatMarkdownSnippet must call inlineMarkdown")
        for args in calls:
            self.assertIn("opts", args, f"inlineMarkdown call missing opts: {args}")


class TestWikiRendering(unittest.TestCase):
    def test_inline_markdown_emits_wiki_marker_when_opted_in(self):
        src = _read(CHAT_RENDER)
        snippet = _slice_between(
            src, "function inlineMarkdown(", "// --- AST_EXPORTS_START ---\nwindow.inlineMarkdown"
        )
        self.assertIn("function inlineMarkdown(text, basePath = \"\", opts = {})", snippet)
        self.assertIn("opts && opts.wikiLinks", snippet)
        self.assertIn("md-wiki-link", snippet)
        self.assertIn('data-wiki-link="true"', snippet)
        self.assertIn("data-file-path=", snippet)
        self.assertIn("data-raw-path=", snippet)
        # Unresolved targets must stay literal (protected-span scanner pushes
        # the raw match back as a plain segment).
        self.assertIn("if (!resolved) {", snippet)
        self.assertIn("segments.push({ text: match[0], wiki: false });", snippet)
        # Wiki text inside ordinary link/image constructs is protected.
        self.assertIn("protectedSpan", snippet)

    def test_resolver_is_exported_and_synchronous(self):
        src = _read(CHAT_RENDER)
        self.assertIn("function resolveWikiLinkTarget(", src)
        self.assertIn("window.resolveWikiLinkTarget = resolveWikiLinkTarget;", src)
        # No async I/O inside the resolver (streaming reconciliation must stay stable).
        snippet = _slice_between(
            src,
            "function resolveWikiLinkTarget(",
            "// --- AST_EXPORTS_START ---\nwindow.resolveWikiLinkTarget",
        )
        self.assertNotIn("await", snippet)
        self.assertNotIn("fetch(", snippet)


class TestClickRouting(unittest.TestCase):
    def test_delegated_listener_distinguishes_wiki_from_ordinary_links(self):
        src = _read(CHAT_RENDER)
        snippet = _slice_between(
            src, "window._mdFileLinkObserver = true;", "// --- moveCopyActionIntoStatsRow.js ---"
        )
        self.assertIn("md-wiki-link", snippet)
        self.assertIn("data-wiki-link", snippet)
        self.assertIn("window.openFileInCurrentTab(path, { ...opts, viewMode: 'render' })", snippet)
        # Ordinary file links keep the openFileTab behavior.
        self.assertIn("window.openFileTab(path, opts);", snippet)
        # The wiki branch must return before falling through to openFileTab.
        self.assertLess(
            snippet.index("openFileInCurrentTab(path"),
            snippet.index("window.openFileTab(path, opts);"),
        )

    def test_modified_and_auxiliary_clicks_are_blocked(self):
        src = _read(CHAT_RENDER)
        self.assertIn("addEventListener('auxclick'", src)
        self.assertRegex(src, r"e\.ctrlKey\s*\|\|\s*e\.metaKey")


class TestCurrentTabNavigation(unittest.TestCase):
    def test_open_file_in_current_tab_is_exported_and_uses_switch_tab(self):
        src = _read(UI_LAYOUT)
        self.assertIn("async function openFileInCurrentTab(filepath, opts = {})", src)
        self.assertIn("window.openFileInCurrentTab = openFileInCurrentTab;", src)
        snippet = _slice_between(
            src,
            "async function openFileInCurrentTab(",
            "// --- AST_EXPORTS_START ---\nwindow.openFileInCurrentTab",
        )
        self.assertIn("await switchTab(target", snippet)
        # Falls back to a normal tab when the active tab is not replaceable.
        self.assertIn("await openFileTab(target, opts);", snippet)
        # Never replaces chat/subagent/attachment/render: virtual entries.
        self.assertIn("t !== 'chat'", snippet)
        self.assertIn("!t.startsWith('render:')", snippet)
        self.assertIn("!t.startsWith('attachment:')", snippet)
        self.assertIn("!isSubagentTab(t)", snippet)
        # On the replace path the old tab is never torn down before the
        # dirty-file decision (the already-open branch may release early since
        # the target tab keeps its own state).
        self.assertIn("await confirmDiscardOrSave(current)", snippet)
        confirm_at = snippet.index("await confirmDiscardOrSave(current)")
        replace_release_at = snippet.index("releaseTabResources(current)", confirm_at)
        self.assertLess(confirm_at, replace_release_at)


class TestFrontmatterRendering(unittest.TestCase):
    def test_frontmatter_table_is_exported_and_opt_in(self):
        src = _read(CHAT_RENDER)
        self.assertIn("function renderFrontmatterTable(", src)
        self.assertIn("window.renderFrontmatterTable = renderFrontmatterTable;", src)
        self.assertIn("function splitYamlArray(", src)
        snippet = _slice_between(
            src,
            "function formatMarkdownSnippet(",
            "// --- AST_EXPORTS_START ---\nwindow.formatMarkdownSnippet",
        )
        # Frontmatter rendering is opt-in via opts.renderFrontmatter.
        self.assertIn("opts.renderFrontmatter", snippet)
        # The table is prepended to the body output.
        self.assertIn("return frontmatterHtml + html;", snippet)

    def test_frontmatter_values_render_links(self):
        src = _read(CHAT_RENDER)
        snippet = _slice_between(
            src,
            "function renderFrontmatterTable(",
            "// --- AST_EXPORTS_START ---\nwindow.renderFrontmatterTable",
        )
        # Values (and array items) go through inlineMarkdown so links work.
        self.assertIn("inlineMarkdown(it, basePath, opts)", snippet)
        self.assertIn("inlineMarkdown(val, basePath, opts)", snippet)
        # The frontmatter block is stripped from the body.
        self.assertIn("rest", snippet)

    def test_split_yaml_array_respects_wiki_spans(self):
        src = _read(CHAT_RENDER)
        snippet = _slice_between(
            src,
            "function splitYamlArray(",
            "// --- renderFrontmatterTable.js ---",
        )
        # Must not split inside [[...]] or quoted strings.
        self.assertIn("wikiDepth", snippet)
        self.assertIn("quote", snippet)


class TestSharedCleanup(unittest.TestCase):
    def test_release_tab_resources_covers_per_tab_state(self):
        src = _read(UI_LAYOUT)
        snippet = _slice_between(
            src,
            "function releaseTabResources(",
            "// --- AST_EXPORTS_START ---\nwindow.releaseTabResources",
        )
        for field in (
            "state.tabViewModes",
            "state.tabViewerIds",
            "_tabDocMetaCache.delete(tabId)",
            "isPdfTab(tabId)",
            "isMediaTab(tabId)",
            "window.viewerHost",
        ):
            self.assertIn(field, snippet, f"releaseTabResources must release {field}")

    def test_close_paths_use_the_shared_helpers(self):
        src = _read(UI_LAYOUT)
        close_tab = _slice_between(
            src, "async function closeTab(tabId)", "// --- AST_EXPORTS_START ---\nwindow.closeTab"
        )
        self.assertIn("await confirmDiscardOrSave(tabId)", close_tab)
        self.assertIn("releaseTabResources(tabId)", close_tab)
        close_no_confirm = _slice_between(
            src,
            "function closeTabNoConfirm(tabId)",
            "function disposeWorkspaceModels(",
        )
        self.assertIn("releaseTabResources(tabId)", close_no_confirm)

    def test_confirm_discard_or_save_keeps_cancel_semantics(self):
        src = _read(UI_LAYOUT)
        snippet = _slice_between(
            src,
            "async function confirmDiscardOrSave(",
            "// --- AST_EXPORTS_START ---\nwindow.confirmDiscardOrSave",
        )
        self.assertIn("if (choice === 'cancel') return false;", snippet)
        self.assertIn("clearFileDirty(tabId);", snippet)


if __name__ == "__main__":
    unittest.main()

